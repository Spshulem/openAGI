import SupervisorChannelsKit
import SwiftUI

/// Evaluates hub freshness into the shared quiet-health presentation:
/// - Plain header text ONLY for:
///   1) `stoppedScanning` on Inbox ("List may be out of date")
///   2) `hubUnreachable` at the composer ("Can't reach OpenAGI…")
/// - Every degraded/offline host or paused source lives inside the health dot popover.
enum QuietHealthEvaluator {
    static func presentation(
        fleetState: FleetState?,
        hubUnreachable: Bool = false,
        hubUnreachableLine: String? = nil
    ) -> InboxHealthPresentation {
        if let health = fleetState?.freshness?.health {
            return InboxHealthPresentation.evaluate(
                stoppedScanning: health.stoppedScanning,
                stoppedHeadline: health.stoppedHeadline,
                hubUnreachable: hubUnreachable,
                hubUnreachableLine: hubUnreachableLine,
                degradedSources: health.degradedSources
            )
        }

        // Legacy hub fallback (before PR 2a shipped `freshness.health`):
        // never emit a global header banner for a single degraded host.
        let status = (fleetState?.freshness?.status ?? "live").lowercased()
        let banner = fleetState?.freshness?.banner
        let scanError = fleetState?.lastErrorText
        let stoppedScanning = (status == "stale") || (scanError != nil && !(scanError ?? "").isEmpty)
        let stoppedHeadline: String?
        if let scanError, !scanError.isEmpty {
            stoppedHeadline = "List may be out of date · \(scanError)"
        } else if status == "stale" {
            stoppedHeadline = banner?.headline ?? "List may be out of date"
        } else {
            stoppedHeadline = nil
        }

        var degraded: [InboxHealthSource] = []
        if let lines = banner?.lines, !stoppedScanning {
            for (idx, line) in lines.enumerated() {
                let lower = line.lowercased()
                if lower.contains("workbench") { continue }
                let label = line.split(separator: ":", maxSplits: 1).first.map(String.init)?.trimmingCharacters(in: .whitespacesAndNewlines)
                degraded.append(
                    InboxHealthSource(
                        id: "legacy-\(idx)",
                        label: (label?.isEmpty == false ? label! : "Coding host"),
                        status: status == "live" ? "degraded" : status,
                        line: line
                    )
                )
            }
        }

        return InboxHealthPresentation.evaluate(
            stoppedScanning: stoppedScanning,
            stoppedHeadline: stoppedHeadline,
            hubUnreachable: hubUnreachable,
            hubUnreachableLine: hubUnreachableLine,
            degradedSources: degraded
        )
    }
}

/// Plain `Button` health dot + popover (no custom `HStack` view label so Duo
/// vertical sidebars always render it cleanly).
struct QuietHealthDotButton: View {
    let presentation: InboxHealthPresentation
    @State private var showingPopover = false

    private var iconName: String {
        switch presentation.dotTone {
        case .ok: return "circle.fill"
        case .caution: return "exclamationmark.circle.fill"
        case .alert: return "exclamationmark.triangle.fill"
        }
    }

    private var tintColor: Color {
        switch presentation.dotTone {
        case .ok: return Theme.live
        case .caution: return Theme.caution
        case .alert: return Theme.alert
        }
    }

    private var accessibilityText: String {
        switch presentation.dotTone {
        case .ok: return "System health, all sources live"
        case .caution:
            let count = presentation.popoverItems.count
            return "System health, \(count) \(count == 1 ? "source" : "sources") degraded"
        case .alert:
            return "System health, attention needed"
        }
    }

    var body: some View {
        Button("System health", systemImage: iconName) {
            showingPopover = true
        }
        .tint(tintColor)
        .accessibilityLabel(accessibilityText)
        .accessibilityIdentifier("quiet-health-dot")
        .popover(isPresented: $showingPopover, arrowEdge: .top) {
            QuietHealthPopoverView(presentation: presentation)
                .presentationCompactAdaptation(.popover)
        }
    }
}

private struct QuietHealthPopoverView: View {
    let presentation: InboxHealthPresentation

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Circle()
                    .fill(dotColor)
                    .frame(width: 8, height: 8)
                Text(headline)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Theme.ink)
            }

            if let inboxWarning = presentation.inboxHeaderWarning {
                Text(inboxWarning)
                    .font(.footnote)
                    .foregroundStyle(Theme.alert)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if let composerWarning = presentation.composerHeaderWarning {
                Text(composerWarning)
                    .font(.footnote)
                    .foregroundStyle(Theme.alert)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if presentation.popoverItems.isEmpty && presentation.inboxHeaderWarning == nil && presentation.composerHeaderWarning == nil {
                Text("All coding hosts and sources are live.")
                    .font(.footnote)
                    .foregroundStyle(Theme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            } else {
                ForEach(presentation.popoverItems) { source in
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text(source.label)
                                .font(.footnote.weight(.semibold))
                                .foregroundStyle(Theme.ink)
                            Spacer(minLength: 8)
                            Text(source.status.capitalized)
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(Theme.caution)
                        }
                        Text(source.line)
                            .font(.caption)
                            .foregroundStyle(Theme.muted)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.vertical, 2)
                }
            }
        }
        .padding(14)
        .frame(minWidth: 250, maxWidth: 340, alignment: .leading)
        .accessibilityIdentifier("quiet-health-popover")
    }

    private var dotColor: Color {
        switch presentation.dotTone {
        case .ok: return Theme.live
        case .caution: return Theme.caution
        case .alert: return Theme.alert
        }
    }

    private var headline: String {
        switch presentation.dotTone {
        case .ok: return "All sources live"
        case .caution:
            let n = presentation.popoverItems.count
            return "\(n) \(n == 1 ? "source" : "sources") degraded"
        case .alert: return "Health alert"
        }
    }
}
