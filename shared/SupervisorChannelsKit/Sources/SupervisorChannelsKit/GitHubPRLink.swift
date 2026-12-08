import Foundation

/// Resolves GitHub Pull Request references (such as `owner/repo#10839`, `#10839`
/// with a fallback repo, or an explicit GitHub PR URL) into safe `https://github.com/.../pull/...` URLs.
public enum GitHubPRLink {
    private static let explicitPRURLPattern = #"^https://github\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/pull/(\d+)(?:[/?#].*)?$"#
    private static let fullRefPattern = #"^([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)#(\d+)$"#
    private static let shortNumberPattern = #"^#?(\d+)$"#
    private static let repoOnlyPattern = #"^([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)$"#
    private static let repoURLPattern = #"^https?://github\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+?)(?:\.git)?(?:/.*)?$"#

    /// Resolves a GitHub PR URL from an explicit URL, a PR ref (`owner/repo#123` or `#123`),
    /// and an optional fallback repository (`owner/repo` or GitHub repo URL).
    public static func url(
        fromRef ref: String?,
        fallbackRepo: String? = nil,
        explicitURL: String? = nil
    ) -> URL? {
        if let explicit = sanitizedExplicitURL(explicitURL) {
            return explicit
        }

        let trimmed = (ref ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        // Allow passing a full GitHub PR URL as the ref itself.
        if let explicit = sanitizedExplicitURL(trimmed) {
            return explicit
        }

        // Strip common leading labels like "PR " or "Pull request ".
        let stripped: String = {
            let lower = trimmed.lowercased()
            if lower.hasPrefix("pull request ") {
                return String(trimmed.dropFirst("pull request ".count)).trimmingCharacters(in: .whitespacesAndNewlines)
            }
            if lower.hasPrefix("pr ") {
                return String(trimmed.dropFirst("pr ".count)).trimmingCharacters(in: .whitespacesAndNewlines)
            }
            return trimmed
        }()

        if let match = firstMatch(stripped, pattern: fullRefPattern),
           let repo = match[1],
           let number = match[2],
           isValidRepoSlug(repo),
           let num = Int(number), num > 0 {
            return URL(string: "https://github.com/\(repo)/pull/\(num)")
        }

        if let match = firstMatch(stripped, pattern: shortNumberPattern),
           let number = match[1],
           let num = Int(number), num > 0,
           let repo = normalizedRepo(fallbackRepo) {
            return URL(string: "https://github.com/\(repo)/pull/\(num)")
        }

        return nil
    }

    /// Extracts an `owner/repo` slug from a PR ref (`owner/repo#123`), a GitHub URL, or a raw `owner/repo` string.
    public static func repo(fromRef raw: String?) -> String? {
        normalizedRepo(raw)
    }

    /// Formats a PR reference as a Markdown link when a valid GitHub PR URL can be resolved,
    /// falling back to plain text otherwise.
    public static func markdown(
        ref: String,
        fallbackRepo: String? = nil,
        explicitURL: String? = nil,
        prefix: String = "Pull request "
    ) -> String {
        let trimmed = ref.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        if let resolved = url(fromRef: trimmed, fallbackRepo: fallbackRepo, explicitURL: explicitURL) {
            return "\(prefix)[\(trimmed)](\(resolved.absoluteString))"
        }
        return "\(prefix)\(trimmed)"
    }

    private static func sanitizedExplicitURL(_ raw: String?) -> URL? {
        let trimmed = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let match = firstMatch(trimmed, pattern: explicitPRURLPattern),
              let repo = match[1],
              let number = match[2],
              isValidRepoSlug(repo),
              let num = Int(number), num > 0 else {
            return nil
        }
        return URL(string: "https://github.com/\(repo)/pull/\(num)")
    }

    private static func normalizedRepo(_ raw: String?) -> String? {
        let trimmed = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if let match = firstMatch(trimmed, pattern: fullRefPattern),
           let repo = match[1], isValidRepoSlug(repo) {
            return repo
        }
        if let match = firstMatch(trimmed, pattern: repoURLPattern),
           let repo = match[1], isValidRepoSlug(repo) {
            return repo
        }
        if let match = firstMatch(trimmed, pattern: repoOnlyPattern),
           let repo = match[1], isValidRepoSlug(repo) {
            return repo
        }
        return nil
    }

    private static func isValidRepoSlug(_ slug: String) -> Bool {
        let parts = slug.split(separator: "/", omittingEmptySubsequences: false)
        guard parts.count == 2 else { return false }
        for part in parts {
            let s = String(part)
            if s.isEmpty || s == "." || s == ".." || s.contains("..") {
                return false
            }
        }
        return true
    }

    private static func firstMatch(_ input: String, pattern: String) -> [Int: String]? {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: []) else { return nil }
        let ns = input as NSString
        guard let result = regex.firstMatch(in: input, range: NSRange(location: 0, length: ns.length)) else {
            return nil
        }
        var groups: [Int: String] = [:]
        for idx in 0..<result.numberOfRanges {
            let range = result.range(at: idx)
            if range.location != NSNotFound {
                groups[idx] = ns.substring(with: range)
            }
        }
        return groups
    }
}
