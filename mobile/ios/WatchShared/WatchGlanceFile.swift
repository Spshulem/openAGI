import Foundation
import SupervisorChannelsKit

/// The Watch's latest glance, in the App Group its widget extension reads.
/// The Watch app writes it from the phone's snapshot; complications only read it.
enum WatchGlanceFile {
    static let kind = "OpenAGIWatchGlance"

    static var url: URL {
        let group = Bundle.main.object(forInfoDictionaryKey: "OpenAGIAppGroup") as? String ?? "group.com.spencershulem.openagi"
        let base = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) ?? URL(filePath: NSTemporaryDirectory())
        return base.appending(path: "watch-glance.json")
    }

    static func load(from url: URL = WatchGlanceFile.url) -> SupervisorGlance? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        let decoder = JSONDecoder(); decoder.dateDecodingStrategy = .iso8601
        return try? decoder.decode(SupervisorGlance.self, from: data)
    }

    /// Writes when the counts changed or the stored glance would soon read
    /// as stale; returns whether complications should reload (each reload
    /// spends the Watch's limited widget budget).
    @discardableResult
    static func save(_ glance: SupervisorGlance, to url: URL = WatchGlanceFile.url, now: Date = Date()) -> Bool {
        if let current = load(from: url), current.sameCounts(as: glance),
           now.timeIntervalSince(current.observedAt) < SupervisorGlance.staleAfter / 2 { return false }
        let encoder = JSONEncoder(); encoder.dateEncodingStrategy = .iso8601
        guard let data = try? encoder.encode(glance) else { return false }
        return (try? data.write(to: url, options: .atomic)) != nil
    }
}
