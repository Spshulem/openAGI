import Foundation
import os
import SupervisorChannelsKit

/// The kind both processes must agree on for WidgetCenter reloads.
public enum SupervisorGlanceKind {
    public static let value = "SupervisorGlance"
}

/// The latest glance, in the App Group container the widget extension can
/// read. The app writes it; widgets only read it.
public enum SupervisorGlanceFile {
    public static var url: URL { SharedContainer.url.appending(path: "supervisor-glance.json") }

    private static let sequenceLock = OSAllocatedUnfairLock<UInt64>(initialState: 0)
    private static let stateLock = OSAllocatedUnfairLock<[String: UInt64]>(initialState: [:])

    /// Allocates a strictly increasing publication sequence number.
    public static func nextSequence() -> UInt64 {
        sequenceLock.withLock { current in
            current &+= 1
            return current
        }
    }

    public static func load(from url: URL = SupervisorGlanceFile.url) -> SupervisorGlance? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        let decoder = JSONDecoder(); decoder.dateDecodingStrategy = .iso8601
        return try? decoder.decode(SupervisorGlance.self, from: data)
    }

    /// Writes when the counts or decision changed, or the stored glance is
    /// about to read as stale. When `sequence` is provided, commits are
    /// guarded so superseded sequence numbers never overwrite newer snapshots.
    /// Returns whether widgets should reload.
    @discardableResult
    public static func save(
        _ glance: SupervisorGlance,
        to url: URL = SupervisorGlanceFile.url,
        now: Date = Date(),
        sequence: UInt64? = nil
    ) -> Bool {
        let key = url.resolvingSymlinksInPath().standardizedFileURL.path
        return stateLock.withLock { latestByPath in
            if let sequence, let latest = latestByPath[key], sequence <= latest {
                return false
            }
            if let current = load(from: url), current.sameCounts(as: glance),
               now.timeIntervalSince(current.observedAt) < SupervisorGlance.staleAfter / 2 {
                if let sequence { latestByPath[key] = sequence }
                return false
            }
            let encoder = JSONEncoder(); encoder.dateEncodingStrategy = .iso8601
            guard let data = try? encoder.encode(glance) else { return false }
            guard (try? data.write(to: url, options: .atomic)) != nil else { return false }
            if let sequence { latestByPath[key] = sequence }
            return true
        }
    }
}
