import Foundation

/// A single quoted block/item targeted by a BoB-style reply (PR 4).
/// `blockPath` is strictly for client scroll/highlight and is never trusted
/// for meaning by the server; the server validates `text` against the parent
/// message inside the same conversation/thread.
public struct ReplySpan: Codable, Sendable, Equatable, Hashable, Identifiable {
    public static let maxSpansPerMessage = 10
    public static let maxTextLength = 600
    public static let maxAnswerLength = 1000

    public let messageId: String
    public let blockPath: String?
    public let itemNumber: Int?
    public let text: String
    public var answer: String?
    public let questionId: String?
    public let itemId: String?

    public var id: String {
        let bp = blockPath ?? ""
        let num = itemNumber ?? 0
        let prefix = String(text.prefix(40))
        return "\(messageId)|\(bp)|\(num)|\(prefix)"
    }

    public init(
        messageId: String,
        blockPath: String? = nil,
        itemNumber: Int? = nil,
        text: String,
        answer: String? = nil,
        questionId: String? = nil,
        itemId: String? = nil
    ) {
        self.messageId = messageId
        self.blockPath = blockPath
        self.itemNumber = itemNumber
        self.text = String(text.trimmingCharacters(in: .whitespacesAndNewlines).prefix(Self.maxTextLength))
        if let rawAnswer = answer {
            self.answer = String(rawAnswer.prefix(Self.maxAnswerLength))
        } else {
            self.answer = nil
        }
        self.questionId = questionId
        self.itemId = itemId
    }

    /// Plain-text fallback when talking to an older hub that does not advertise
    /// `capabilities.replySpans == true`. Preserves every quote and answer.
    public static func formatPlainTextFallback(spans: [ReplySpan], trailingText: String) -> String {
        var sections: [String] = []
        for span in spans.prefix(maxSpansPerMessage) {
            let cleanQuote = span.text
                .replacingOccurrences(of: "\r\n", with: "\n")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            guard !cleanQuote.isEmpty else { continue }
            let prefix = span.itemNumber.map { "\($0). " } ?? ""
            let quotedLines = cleanQuote
                .split(separator: "\n", omittingEmptySubsequences: false)
                .enumerated()
                .map { idx, line in "> \(idx == 0 ? prefix : "")\(line)" }
                .joined(separator: "\n")
            let trimmedAnswer = span.answer?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if trimmedAnswer.isEmpty {
                sections.append(quotedLines)
            } else {
                sections.append("\(quotedLines)\n\(trimmedAnswer)")
            }
        }
        let tail = trailingText.trimmingCharacters(in: .whitespacesAndNewlines)
        if !tail.isEmpty {
            sections.append(tail)
        }
        return sections.joined(separator: "\n\n")
    }

    /// Short human label used in stacked queue rows and sent quote bars.
    public static func queuePreviewLabel(spans: [ReplySpan], fallbackText: String) -> String {
        let trimmedFallback = fallbackText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let first = spans.first else {
            return trimmedFallback
        }
        let target: String = {
            if let num = first.itemNumber, num > 0 { return "item \(num)" }
            let snippet = first.text
                .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if snippet.count <= 28 { return "\"\(snippet)\"" }
            return "\"\(snippet.prefix(27))…\""
        }()
        let replyText = (first.answer?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 }
            ?? (trimmedFallback.isEmpty ? nil : trimmedFallback)
        if spans.count > 1 {
            if let replyText {
                return "↩ \(target) +\(spans.count - 1) · \"\(replyText)\""
            }
            return "↩ \(spans.count) quoted items"
        }
        if let replyText {
            return "↩ \(target) · \"\(replyText)\""
        }
        return "↩ \(target)"
    }
}
