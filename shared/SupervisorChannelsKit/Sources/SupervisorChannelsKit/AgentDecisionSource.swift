#if canImport(SwiftUI) && (os(iOS) || os(macOS))
import SwiftUI

/// The reply that raised the question, independent of newer chat turns.
public struct AgentDecisionSource: View {
    private let message: String
    private let excerpt: Bool
    @State private var expanded = false

    public init(_ message: String?, excerpt: Bool) {
        self.message = message?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        self.excerpt = excerpt
    }

    public var body: some View {
        if !message.isEmpty {
            let long = message.count > 2000
            let displayed = long && !expanded ? Self.previewText(for: message, limit: 1800) : message
            VStack(alignment: .leading, spacing: 8) {
                Text(excerpt ? "Agent’s message (excerpt)" : "Agent’s original message")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                Self.formattedText(displayed)
                    .font(.callout)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .accessibilityIdentifier("decision-source-text")
                if long {
                    Button(expanded ? "Show less" : (excerpt ? "Show entire excerpt" : "Show full message")) {
                        expanded.toggle()
                    }
                    .buttonStyle(.borderless)
                    .accessibilityIdentifier("decision-source-toggle")
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private static func previewText(for text: String, limit: Int) -> String {
        guard text.count > limit else { return text }
        let prefix = String(text.prefix(limit))
        let minCut = Int(Double(limit) * 0.6)
        if let para = prefix.range(of: "\n\n", options: .backwards),
           prefix.distance(from: prefix.startIndex, to: para.lowerBound) >= minCut {
            return String(prefix[..<para.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines) + "…"
        }
        if let line = prefix.lastIndex(of: "\n"),
           prefix.distance(from: prefix.startIndex, to: line) >= minCut {
            return String(prefix[..<line]).trimmingCharacters(in: .whitespacesAndNewlines) + "…"
        }
        if let space = prefix.lastIndex(of: " "),
           prefix.distance(from: prefix.startIndex, to: space) >= minCut {
            return String(prefix[..<space]).trimmingCharacters(in: .whitespacesAndNewlines) + "…"
        }
        return prefix.trimmingCharacters(in: .whitespacesAndNewlines) + "…"
    }

    private static func formattedText(_ raw: String) -> Text {
        if #available(iOS 15.0, macOS 12.0, *),
           let parsed = try? AttributedString(
               markdown: raw,
               options: AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
           ) {
            return Text(parsed)
        }
        return Text(verbatim: raw)
    }
}
#endif
