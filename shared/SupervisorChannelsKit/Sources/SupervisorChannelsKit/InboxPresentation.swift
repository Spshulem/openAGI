import Foundation

/// A single non-live source reported by the hub's debounced `freshness.health`.
public struct InboxHealthSource: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var label: String
    public var status: String
    public var reason: String?
    public var line: String
    public var lastSuccessAt: String?
    public var nextRetryAt: String?
    public var since: String?

    public init(
        id: String,
        label: String,
        status: String,
        reason: String? = nil,
        line: String,
        lastSuccessAt: String? = nil,
        nextRetryAt: String? = nil,
        since: String? = nil
    ) {
        self.id = id
        self.label = label
        self.status = status
        self.reason = reason
        self.line = line
        self.lastSuccessAt = lastSuccessAt
        self.nextRetryAt = nextRetryAt
        self.since = since
    }
}

public enum InboxHealthDotTone: String, Equatable, Sendable {
    case ok
    case caution
    case alert
}

/// Quiet health presentation shared by iOS and macOS:
/// - Only two conditions show plain text in primary headers:
///   1) `stoppedScanning` -> `inboxHeaderWarning`
///   2) `hubUnreachable`  -> `composerHeaderWarning`
/// - Everything else (e.g. one offline coding host, quota pause) lives inside
///   the quiet health dot and its popover.
public struct InboxHealthPresentation: Equatable, Sendable {
    public let dotTone: InboxHealthDotTone
    public let inboxHeaderWarning: String?
    public let composerHeaderWarning: String?
    public let popoverItems: [InboxHealthSource]

    public init(
        dotTone: InboxHealthDotTone,
        inboxHeaderWarning: String?,
        composerHeaderWarning: String?,
        popoverItems: [InboxHealthSource]
    ) {
        self.dotTone = dotTone
        self.inboxHeaderWarning = inboxHeaderWarning
        self.composerHeaderWarning = composerHeaderWarning
        self.popoverItems = popoverItems
    }

    public static func evaluate(
        stoppedScanning: Bool,
        stoppedHeadline: String?,
        hubUnreachable: Bool,
        hubUnreachableLine: String?,
        degradedSources: [InboxHealthSource]
    ) -> InboxHealthPresentation {
        let trimmedStopped = stoppedHeadline?.trimmingCharacters(in: .whitespacesAndNewlines)
        let inboxWarning = stoppedScanning
            ? ((trimmedStopped?.isEmpty == false ? trimmedStopped : nil) ?? "List may be out of date")
            : nil

        let trimmedHub = hubUnreachableLine?.trimmingCharacters(in: .whitespacesAndNewlines)
        let composerWarning = hubUnreachable
            ? ((trimmedHub?.isEmpty == false ? trimmedHub : nil) ?? "Can't reach OpenAGI — sends will wait until reconnected")
            : nil

        let tone: InboxHealthDotTone
        if stoppedScanning || hubUnreachable {
            tone = .alert
        } else if !degradedSources.isEmpty {
            tone = .caution
        } else {
            tone = .ok
        }

        return InboxHealthPresentation(
            dotTone: tone,
            inboxHeaderWarning: inboxWarning,
            composerHeaderWarning: composerWarning,
            popoverItems: degradedSources
        )
    }
}

public enum InboxGroupedThreadsLabel {
    public static func format(count: Int, titles: [String]) -> String? {
        guard count >= 2 else { return nil }
        let cleaned = titles
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        guard !cleaned.isEmpty else {
            return "\(count) threads"
        }
        let shown = cleaned.prefix(3).joined(separator: ", ")
        let extra = count - min(cleaned.count, 3)
        if extra > 0 {
            return "\(count) threads · \(shown) +\(extra)"
        }
        return "\(count) threads · \(shown)"
    }
}

public enum InboxPartialDeliveryCopy {
    public static func format(deliveredCount: Int, failedTitles: [String]) -> String? {
        let cleaned = failedTitles
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        guard !cleaned.isEmpty else { return nil }
        let deliveredPart = deliveredCount == 1 ? "1 thread" : "\(deliveredCount) threads"
        return "Delivered to \(deliveredPart); failed on: \(cleaned.joined(separator: ", "))."
    }
}
