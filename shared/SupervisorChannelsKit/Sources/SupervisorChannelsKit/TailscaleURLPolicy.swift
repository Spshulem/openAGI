import Foundation

/// Allows `https://` for any host and `http://` strictly for Tailscale hosts
/// (`*.ts.net` or IPv4 inside CGNAT `100.64.0.0/10`: `100.64.0.0` – `100.127.255.255`).
/// Arbitrary plaintext `http://` links (including non-Tailscale `100.x`) are rejected.
public enum TailscaleURLPolicy {
    public static func isAllowedPreviewURL(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased(), let host = url.host?.lowercased(), !host.isEmpty else {
            return false
        }
        if scheme == "https" {
            return true
        }
        guard scheme == "http" else {
            return false
        }
        return isTailscaleHost(host)
    }

    public static func isAllowedPreviewURLString(_ raw: String) -> Bool {
        guard let url = URL(string: raw.trimmingCharacters(in: .whitespacesAndNewlines)) else {
            return false
        }
        return isAllowedPreviewURL(url)
    }

    /// Resolves a relative path (such as `/api/media/med_abc?mt=<exp>.<sig>`) against `baseURL`
    /// when `raw` has no scheme, and validates the resulting URL with `isAllowedPreviewURL`.
    /// Full URLs (with a scheme) are validated directly without rewriting their origin, and
    /// protocol-relative URLs (`//host/...`) are rejected.
    public static func resolveAndValidatePreviewURL(_ raw: String, relativeTo baseURL: URL?) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.hasPrefix("//") else {
            return nil
        }
        guard let parsed = URL(string: trimmed) else {
            return nil
        }
        if parsed.scheme != nil {
            return isAllowedPreviewURL(parsed) ? parsed : nil
        }
        guard let baseURL,
              let resolved = URL(string: trimmed, relativeTo: baseURL)?.absoluteURL,
              isAllowedPreviewURL(resolved) else {
            return nil
        }
        return resolved
    }

    public static func isTailscaleHost(_ rawHost: String) -> Bool {
        let host = rawHost.trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "."))
            .lowercased()
        guard !host.isEmpty else { return false }
        if host.hasSuffix(".ts.net") {
            return host.count > ".ts.net".count
        }
        let parts = host.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4 else { return false }
        var octets: [Int] = []
        octets.reserveCapacity(4)
        for part in parts {
            guard !part.isEmpty, part.allSatisfy(\.isNumber), let value = Int(part), (0...255).contains(value) else {
                return false
            }
            octets.append(value)
        }
        return octets[0] == 100 && (64...127).contains(octets[1])
    }
}
