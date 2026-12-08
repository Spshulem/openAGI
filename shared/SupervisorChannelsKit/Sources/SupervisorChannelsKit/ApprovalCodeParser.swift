import Foundation

/// A single pending confirmation code extracted from an assistant reply
/// (e.g., `Say 'yes 12' to Send to Defense Chronicles App Setup, queued behind its active turn.`).
public struct ApprovalCodePromptItem: Identifiable, Equatable, Sendable {
    public let code: String
    public let label: String?
    public var id: String { code }

    public init(code: String, label: String? = nil) {
        self.code = code
        self.label = label
    }

    /// Compact button title such as `Approve 12 · Defense Chronicles App Setup`
    /// or `Approve 12` when no action label was parsed.
    public var approveTitle: String {
        guard let label, !label.isEmpty else { return "Approve \(code)" }
        return "Approve \(code) · \(label)"
    }
}

public enum ApprovalCodeParser {
    private static let pattern = #"(?i)\bsay\s+['"\u2018\u2019\u201C\u201D`]*yes\s+(\d{2,3})['"\u2018\u2019\u201C\u201D`]*(?:\s+to\s+([^\n]+))?"#
    private static let codeRegex: NSRegularExpression? = try? NSRegularExpression(pattern: pattern)
    private static let stripRegexes: [NSRegularExpression] = [
        #"(?i),?\s*queued behind its active turn\.?$"#,
        #"(?i),?\s*queued behind [^\n.]{0,60}\.?$"#,
        #"(?i)\s*\(or say ['"\u2018\u2019\u201C\u201D`]*no\s+\d{2,3}['"\u2018\u2019\u201C\u201D`]*[^)]*\)\.?$"#,
        #"(?i)\.\s+Say\s+['"\u2018\u2019\u201C\u201D`]*no\b.*$"#
    ].compactMap { try? NSRegularExpression(pattern: $0) }
    private static let leadingSendToRegex: NSRegularExpression? = try? NSRegularExpression(pattern: #"(?i)^send\s+to\s+"#)

    /// Extracts every distinct confirmation code in appearance order along with
    /// a clean, compact action summary for each item.
    public static func extractAll(from text: String) -> [ApprovalCodePromptItem] {
        guard text.range(of: "yes", options: .caseInsensitive) != nil,
              let regex = codeRegex else { return [] }
        let fullRange = NSRange(text.startIndex..<text.endIndex, in: text)
        let matches = regex.matches(in: text, range: fullRange)
        var seen = Set<String>()
        var items: [ApprovalCodePromptItem] = []

        for match in matches {
            guard match.numberOfRanges > 1,
                  let codeRange = Range(match.range(at: 1), in: text) else { continue }
            let code = String(text[codeRange])
            guard seen.insert(code).inserted else { continue }
            var label: String? = nil
            if match.numberOfRanges > 2,
               match.range(at: 2).location != NSNotFound,
               let rawRange = Range(match.range(at: 2), in: text) {
                label = cleanLabel(String(text[rawRange]))
            }
            items.append(ApprovalCodePromptItem(code: code, label: label))
        }
        return items
    }

    public static func extractFirstCode(from text: String) -> String? {
        extractAll(from: text).first?.code
    }

    public static func approveAllCommand(for items: [ApprovalCodePromptItem]) -> String {
        items.map { "yes \($0.code)" }.joined(separator: ", ")
    }

    public static func cancelAllCommand(for items: [ApprovalCodePromptItem]) -> String {
        items.map { "no \($0.code)" }.joined(separator: ", ")
    }

    private static func cleanLabel(_ raw: String) -> String? {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if let sentenceBreak = s.range(of: ". ") {
            s = String(s[..<sentenceBreak.lowerBound])
        }
        // Drop trailing boilerplate clauses that add noise to button labels.
        for rx in stripRegexes {
            let r = NSRange(s.startIndex..<s.endIndex, in: s)
            s = rx.stringByReplacingMatches(in: s, range: r, withTemplate: "")
        }
        // Strip leading "Send to " when it makes a target name cleaner while keeping short verbs intact.
        if let rx = leadingSendToRegex {
            let r = NSRange(s.startIndex..<s.endIndex, in: s)
            let stripped = rx.stringByReplacingMatches(in: s, range: r, withTemplate: "")
            if !stripped.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                s = stripped
            }
        }
        s = s.trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: ".,;:")))
        guard !s.isEmpty else { return nil }
        if s.count > 44 {
            return String(s.prefix(43)).trimmingCharacters(in: .whitespaces) + "…"
        }
        return s
    }
}
