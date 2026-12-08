import Foundation

/// Thread-safe cached ISO-8601 date parser avoiding per-row `ISO8601DateFormatter` allocations.
public enum CachedISO8601Parser {
    private static let lock = NSLock()
    private static let fractionalFormatter: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()
    private static let plainFormatter: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter
    }()

    public static func parse(_ value: String) -> Date? {
        guard !value.isEmpty else { return nil }
        lock.lock()
        defer { lock.unlock() }
        if let date = fractionalFormatter.date(from: value) {
            return date
        }
        return plainFormatter.date(from: value)
    }
}
