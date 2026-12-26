import SupervisorChannelsKit
import SwiftUI

enum MacQuietHealthEvaluator {
  static func presentation(
    status: FleetStatus?,
    hubUnreachable: Bool = false,
    hubUnreachableLine: String? = nil
  ) -> InboxHealthPresentation {
    if let health = status?.freshnessHealth {
      return InboxHealthPresentation.evaluate(
        stoppedScanning: health.stoppedScanning,
        stoppedHeadline: health.stoppedHeadline,
        hubUnreachable: hubUnreachable,
        hubUnreachableLine: hubUnreachableLine,
        degradedSources: health.degradedSources
      )
    }

    // Legacy hub fallback (before PR 2a shipped `freshness.health`):
    // do not dump offline coding hosts into primary headers.
    let scanError = status?.lastError?.trimmingCharacters(in: .whitespacesAndNewlines)
    let hasScanError = (scanError?.isEmpty == false)
    let lines = status?.freshness ?? []
    let stoppedHeadline = hasScanError ? "List may be out of date · \(scanError!)" : nil
    let degraded: [InboxHealthSource] = hasScanError ? [] : lines.dropFirst().enumerated().compactMap { idx, line in
      let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty, !trimmed.lowercased().contains("workbench") else { return nil }
      let label = trimmed.split(separator: ":", maxSplits: 1).first.map(String.init)?.trimmingCharacters(in: .whitespacesAndNewlines)
      return InboxHealthSource(
        id: "legacy-\(idx)",
        label: (label?.isEmpty == false ? label! : "Coding host"),
        status: "degraded",
        line: trimmed
      )
    }

    return InboxHealthPresentation.evaluate(
      stoppedScanning: hasScanError,
      stoppedHeadline: stoppedHeadline,
      hubUnreachable: hubUnreachable,
      hubUnreachableLine: hubUnreachableLine,
      degradedSources: degraded
    )
  }
}

struct MacQuietHealthDotButton: View {
  let presentation: InboxHealthPresentation
  @State private var showingPopover = false

  private var dotColor: Color {
    switch presentation.dotTone {
    case .ok: return WorkspaceTheme.live
    case .caution: return WorkspaceTheme.caution
    case .alert: return WorkspaceTheme.alert
    }
  }

  private var helpText: String {
    switch presentation.dotTone {
    case .ok: return "All sources live"
    case .caution:
      let n = presentation.popoverItems.count
      return "\(n) \(n == 1 ? "source" : "sources") degraded — click for details"
    case .alert:
      return "Health alert — click for details"
    }
  }

  var body: some View {
    Button {
      showingPopover.toggle()
    } label: {
      Circle()
        .fill(dotColor)
        .frame(width: 8, height: 8)
        .padding(5)
        .contentShape(Circle())
    }
    .buttonStyle(.plain)
    .help(helpText)
    .accessibilityLabel("System health")
    .accessibilityValue(helpText)
    .accessibilityIdentifier("quiet-health-dot")
    .popover(isPresented: $showingPopover, arrowEdge: .bottom) {
      VStack(alignment: .leading, spacing: 8) {
        HStack(spacing: 6) {
          Circle().fill(dotColor).frame(width: 8, height: 8)
          Text(popoverTitle)
            .font(.system(size: 12.5, weight: .semibold))
            .foregroundStyle(WorkspaceTheme.ink)
        }
        if let stopped = presentation.inboxHeaderWarning {
          Text(stopped)
            .font(.system(size: 11.5))
            .foregroundStyle(WorkspaceTheme.alert)
            .fixedSize(horizontal: false, vertical: true)
        }
        if let unreachable = presentation.composerHeaderWarning {
          Text(unreachable)
            .font(.system(size: 11.5))
            .foregroundStyle(WorkspaceTheme.alert)
            .fixedSize(horizontal: false, vertical: true)
        }
        if presentation.popoverItems.isEmpty && presentation.inboxHeaderWarning == nil && presentation.composerHeaderWarning == nil {
          Text("All coding hosts and sources are live.")
            .font(.system(size: 11.5))
            .foregroundStyle(WorkspaceTheme.muted)
        } else {
          ForEach(presentation.popoverItems) { src in
            VStack(alignment: .leading, spacing: 2) {
              HStack(spacing: 6) {
                Text(src.label)
                  .font(.system(size: 11.5, weight: .semibold))
                  .foregroundStyle(WorkspaceTheme.ink)
                Spacer(minLength: 8)
                Text(src.status.capitalized)
                  .font(.system(size: 10, weight: .semibold))
                  .foregroundStyle(WorkspaceTheme.caution)
              }
              Text(src.line)
                .font(.system(size: 11))
                .foregroundStyle(WorkspaceTheme.muted)
                .fixedSize(horizontal: false, vertical: true)
            }
          }
        }
      }
      .padding(12)
      .frame(minWidth: 250, maxWidth: 340, alignment: .leading)
      .accessibilityIdentifier("quiet-health-popover")
    }
  }

  private var popoverTitle: String {
    switch presentation.dotTone {
    case .ok: return "All sources live"
    case .caution:
      let n = presentation.popoverItems.count
      return "\(n) \(n == 1 ? "source" : "sources") degraded"
    case .alert: return "Health alert"
    }
  }
}
