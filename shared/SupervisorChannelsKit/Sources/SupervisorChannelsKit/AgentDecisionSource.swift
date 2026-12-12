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
            let long = message.count > 700
            VStack(alignment: .leading, spacing: 8) {
                Text(excerpt ? "Agent’s message (excerpt)" : "Agent’s original message")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                // Preserve closing questions and caveats in the preview.
                Text(verbatim: long && !expanded
                    ? "\(message.prefix(310))\n[…]\n\(message.suffix(320))" : message)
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
}
#endif
