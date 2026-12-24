import Foundation
import SupervisorChannelsKit

/// The kind both processes must agree on for WidgetCenter reloads.
public enum SupervisorGlanceKind {
    public static let value = "SupervisorGlance"
}

/// The latest glance, in the App Group container the widget extension can
/// read. The app writes it; widgets only read it.
public enum SupervisorGlanceFile {
    public static var url: URL { SharedContainer.url.appending(path: "supervisor-glance.json") }

    public static func load(from url: URL = SupervisorGlanceFile.url) -> SupervisorGlance? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        let decoder = JSONDecoder(); decoder.dateDecodingStrategy = .iso8601
        return try? decoder.decode(SupervisorGlance.self, from: data)
    }

    /// Writes when the counts or decision changed, or the stored glance is
    /// about to read as stale. Returns whether widgets should reload.
    @discardableResult
    public static func save(_ glance: SupervisorGlance, to url: URL = SupervisorGlanceFile.url, now: Date = Date()) -> Bool {
        if let current = load(from: url), current.sameCounts(as: glance),
           now.timeIntervalSince(current.observedAt) < SupervisorGlance.staleAfter / 2 {
            return false
        }
        let encoder = JSONEncoder(); encoder.dateEncodingStrategy = .iso8601
        guard let data = try? encoder.encode(glance) else { return false }
        return (try? data.write(to: url, options: .atomic)) != nil
    }
}
