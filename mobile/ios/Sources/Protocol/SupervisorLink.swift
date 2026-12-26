import Foundation

// One handoff for notification, widget and Live Activity navigation. Links
// only select a session; they never answer or approve anything.
public enum SupervisorLink {
    public static func url(threadKey: String? = nil, questionID: String? = nil) -> URL {
        var parts = URLComponents()
        parts.scheme = "openagi"
        parts.host = "supervisor"
        var items: [URLQueryItem] = []
        if let questionID, !questionID.isEmpty {
            items.append(URLQueryItem(name: "question", value: questionID))
        }
        if let threadKey, !threadKey.isEmpty {
            items.append(URLQueryItem(name: "thread", value: threadKey))
        }
        if !items.isEmpty { parts.queryItems = items }
        return parts.url!
    }

    public static func threadKey(in url: URL) -> String? {
        value("thread", in: url)
    }

    public static func questionID(in url: URL) -> String? {
        value("question", in: url)
    }

    private static func value(_ name: String, in url: URL) -> String? {
        guard url.scheme == "openagi", url.host == "supervisor",
              let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
              let value = items.first(where: { $0.name == name })?.value,
              !value.isEmpty, value.count <= 512 else { return nil }
        return value
    }

    /// Older and current hubs use the same verification template. Change
    /// only its routing fields, leaving quoted agent replies untouched.
    static func verificationMarkdown(_ text: String) -> String {
        guard text.hasPrefix("**Post-send verification") else { return text }
        var lines = text.components(separatedBy: "\n")
        for index in lines.indices {
            for (field, name, title) in [("Session", "thread", "Open session"), ("Action card", "question", "Review decision")] {
                let prefix = "- **\(field):** `"
                let line = lines[index]
                guard line.hasPrefix(prefix) else { continue }
                let rest = line.dropFirst(prefix.count)
                guard let end = rest.firstIndex(of: "`") else { continue }
                let key = String(rest[..<end])
                guard !key.isEmpty, key.count <= 512 else { continue }
                var allowed = CharacterSet.alphanumerics
                allowed.insert(charactersIn: "-._~")
                guard let encoded = key.addingPercentEncoding(withAllowedCharacters: allowed) else { continue }
                lines[index] = "- [\(title)](openagi://supervisor?\(name)=\(encoded))" + rest[rest.index(after: end)...]
                if name == "thread" {
                    lines[0] = lines[0].replacingOccurrences(of: key, with: "Session")
                }
            }
        }
        return lines.joined(separator: "\n")
    }
}
