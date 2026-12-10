import Foundation

/// Detects whether a Needs You decision button or option is an input-seeking
/// placeholder (for example `"Choose a domain"`, `"Name Studio owner"`, or
/// `"Identify TikTok owner"`) rather than a concrete action/choice (for example
/// `"Approve"`, `"Merge #11295"`, or `"Wait for CI"`).
///
/// When `requiresCustomInput` returns `true`, clients must open a guided Answer
/// Composer so the owner can type their real value instead of firing the
/// placeholder label verbatim.
public enum NeedsYouInputDetector {
    /// Exact normalized labels (after trimming whitespace and trailing
    /// ellipsis/punctuation) that always ask the owner to type an answer.
    private static let exactInputLabels: Set<String> = [
        "answer question",
        "choose",
        "custom",
        "custom answer",
        "custom reply",
        "custom response",
        "enter",
        "other",
        "other (specify)",
        "pick",
        "provide",
        "select",
        "specify",
        "supply",
        "type answer",
        "type custom answer",
        "type response",
    ]

    /// Input-seeking verb/prompt prefixes that expect a user-supplied value
    /// when followed by whitespace (or delimiter punctuation like `:` / `(`).
    private static let inputPrefixes: [String] = [
        "choose",
        "pick",
        "select",
        "name",
        "identify",
        "provide",
        "enter",
        "specify",
        "supply",
        "share",
        "custom",
        "other",
        "type",
        "input",
        "fill in",
        "answer question",
    ]

    /// Returns `true` when `explicitFlag == true`, OR when the trimmed label
    /// matches an input-seeking placeholder pattern rather than a concrete
    /// action or choice.
    public static func requiresCustomInput(label: String, explicitFlag: Bool? = nil) -> Bool {
        if explicitFlag == true {
            return true
        }

        let trimmed = label.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }

        let collapsed = trimmed
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .lowercased()

        // Strip trailing ellipsis/punctuation for exact matching (e.g. "Other…", "Custom...").
        let stripped = collapsed
            .replacingOccurrences(of: #"[\s….:!?]+$"#, with: "", options: .regularExpression)

        guard !stripped.isEmpty else { return false }

        if exactInputLabels.contains(stripped) {
            return true
        }

        for prefix in inputPrefixes {
            guard stripped.hasPrefix(prefix) else { continue }
            if stripped.count == prefix.count {
                // Only treat bare single-word prefixes in `exactInputLabels` as input-seeking
                // (already handled above); bare "name", "share", "identify" alone are skipped.
                continue
            }
            let nextIndex = stripped.index(stripped.startIndex, offsetBy: prefix.count)
            let boundaryChar = stripped[nextIndex]
            if boundaryChar == " " || boundaryChar == ":" || boundaryChar == "(" || boundaryChar == "-" || boundaryChar == "/" {
                return true
            }
        }

        return false
    }

    /// Returns a helpful, context-aware placeholder for the guided Answer Composer.
    public static func suggestedPlaceholder(for label: String, headline: String? = nil) -> String {
        let combined = [label, headline ?? ""]
            .joined(separator: " ")
            .lowercased()

        if combined.contains("domain") || combined.contains("hostname") || combined.contains("subdomain") {
            return "Type domain (e.g. share.buildbetter.app)…"
        }
        if combined.contains("owner") || combined.contains("assignee") {
            return "Type owner name or handle…"
        }
        if combined.contains("email") {
            return "Type email address…"
        }
        if combined.contains("url") || combined.contains("link") || combined.contains("endpoint") {
            return "Type URL (e.g. https://example.com)…"
        }
        if combined.contains("branch") {
            return "Type branch name…"
        }
        return "Type your answer…"
    }

    /// Returns the prompt shown above the Answer Composer input field.
    public static func suggestedPrompt(for label: String?, explicitPrompt: String? = nil) -> String {
        if let explicit = explicitPrompt?.trimmingCharacters(in: .whitespacesAndNewlines), !explicit.isEmpty {
            return explicit
        }
        let cleanedLabel = (label ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if cleanedLabel.isEmpty {
            return "Provide your custom answer"
        }
        return "Provide your answer for: \(cleanedLabel)"
    }
}
