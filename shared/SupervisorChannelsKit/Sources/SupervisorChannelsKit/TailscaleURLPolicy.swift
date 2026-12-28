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
