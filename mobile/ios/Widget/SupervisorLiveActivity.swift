import ActivityKit
import SwiftUI
import WidgetKit

// Live Activity for active agent sessions. The sealed content state is opened
// with the shared push key (Keychain + App Group mirror). Opening the app also
// locally updates/heals the activity with real project, step, and progress data.
struct SupervisorLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: SupervisorActivityAttributes.self) { context in
            let plaintext = Self.open(context.state)
            let targetURL = SupervisorLink.url(
                threadKey: plaintext?.topThreadKey ?? plaintext?.rows.first?.key,
                questionID: plaintext?.topQuestionId ?? plaintext?.rows.first?.questionId
            )
            SupervisorActivityView(plaintext: plaintext, stale: context.isStale)
                .widgetURL(targetURL)
        } dynamicIsland: { context in
            let plaintext = Self.open(context.state)
            let stale = context.isStale || plaintext?.isOutdated() != false
            let targetURL = SupervisorLink.url(
                threadKey: plaintext?.topThreadKey ?? plaintext?.rows.first?.key,
                questionID: plaintext?.topQuestionId ?? plaintext?.rows.first?.questionId
            )
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    Text(plaintext?.displayHeadline ?? "Agent sessions")
                        .font(.caption.weight(.semibold))
                        .lineLimit(1)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    if stale {
                        Image(systemName: "wifi.exclamationmark").foregroundStyle(.secondary)
                    } else if let you = plaintext?.counts.you, you > 0 {
                        Label("\(you)", systemImage: "person.fill.questionmark").font(.caption.weight(.semibold)).foregroundStyle(.orange)
                    } else if let working = plaintext?.counts.working, working > 0 {
                        Label("\(working)", systemImage: "bolt.fill").font(.caption.weight(.semibold)).foregroundStyle(.green)
                    }
                }
                DynamicIslandExpandedRegion(.bottom) {
                    SupervisorActivityView(plaintext: plaintext, stale: context.isStale, compact: true)
                }
            } compactLeading: {
                if stale {
                    Image(systemName: "wifi.exclamationmark").foregroundStyle(.secondary)
                } else if let count = plaintext?.counts.you, count > 0 {
                    Label("\(count)", systemImage: "person.fill.questionmark").foregroundStyle(.orange)
                } else if let count = plaintext?.counts.blocked, count > 0 {
                    Label("\(count)", systemImage: "exclamationmark.octagon").foregroundStyle(.red)
                } else {
                    Image(systemName: "bolt.fill").foregroundStyle(.green)
                }
            } compactTrailing: {
                if let working = plaintext?.counts.working, working > 0 {
                    Text("\(working) active")
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(stale ? Color.secondary : Color.green)
                } else {
                    Text("\(plaintext?.counts.working ?? 0)")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(stale ? Color.secondary : Color.green)
                }
            } minimal: {
                if stale {
                    Image(systemName: "wifi.exclamationmark")
                } else if let count = plaintext?.counts.you, count > 0 {
                    Text("\(count)").foregroundStyle(.orange)
                } else if let count = plaintext?.counts.blocked, count > 0 {
                    Text("\(count)").foregroundStyle(.red)
                } else {
                    Image(systemName: "bolt.fill")
                }
            }
            .widgetURL(targetURL)
        }
    }

    static func open(_ state: SupervisorActivityAttributes.ContentState) -> SupervisorActivityPlaintext? {
        SupervisorActivityPlaintext.open(sealed: state.sealed, key: PushKeyStore.load())
    }
}

private struct SupervisorActivityView: View {
    let plaintext: SupervisorActivityPlaintext?
    let stale: Bool
    var compact = false

    private var outdated: Bool { stale || plaintext?.isOutdated() != false }

    var body: some View {
        VStack(alignment: .leading, spacing: compact ? 6 : 8) {
            if !compact {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(plaintext?.displayHeadline ?? "Agent sessions")
                        .font(.headline)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    if let plaintext, !plaintext.countsLine.isEmpty,
                       plaintext.countsLine != plaintext.displayHeadline {
                        Text(plaintext.countsLine)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(Color.secondary)
                            .lineLimit(1)
                    }
                }
            }
            if let plaintext {
                if outdated {
                    Label("Updates paused · Showing last known sessions", systemImage: "wifi.exclamationmark")
                        .font(.caption).foregroundStyle(.secondary)
                } else if plaintext.partial {
                    Label("Some sessions unavailable", systemImage: "exclamationmark.triangle")
                        .font(.caption).foregroundStyle(.secondary)
                }
                ForEach(plaintext.rows.prefix(compact ? 2 : 3)) { row in
                    Link(destination: SupervisorLink.url(threadKey: row.key, questionID: row.questionId)) {
                        HStack(alignment: .top, spacing: 7) {
                            Image(systemName: symbol(row.group))
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(outdated ? Color.secondary : color(row.group))
                                .padding(.top, 2)
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(alignment: .firstTextBaseline, spacing: 5) {
                                    if let project = row.project, !project.isEmpty {
                                        Text(project)
                                            .font(.caption2.weight(.semibold))
                                            .padding(.horizontal, 5)
                                            .padding(.vertical, 1)
                                            .background(color(row.group).opacity(0.16), in: Capsule())
                                            .foregroundStyle(outdated ? Color.secondary : color(row.group))
                                            .lineLimit(1)
                                    }
                                    Text(row.title)
                                        .font(.subheadline.weight(.medium))
                                        .lineLimit(1)
                                    Spacer(minLength: 4)
                                    if !outdated, let since = row.sinceDate {
                                        Text(since, style: .timer)
                                            .font(.caption2.monospacedDigit())
                                            .foregroundStyle(.secondary)
                                            .multilineTextAlignment(.trailing)
                                    }
                                }
                                if let detail = row.detailLine {
                                    Text(detail)
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                }
                                if let done = row.progressDone, let total = row.progressTotal, total > 0 {
                                    ProgressView(value: Double(min(done, total)), total: Double(total))
                                        .tint(color(row.group))
                                        .scaleEffect(x: 1, y: 0.75, anchor: .center)
                                }
                            }
                        }
                    }
                    .accessibilityLabel("Open session: \(row.title)")
                }
                HStack {
                    if let row = plaintext.rows.first {
                        Link(destination: SupervisorLink.url(threadKey: row.key, questionID: row.questionId)) {
                            Label(row.group == "you" || row.group == "blocked" ? "Review" : "Open session", systemImage: "arrow.up.forward.app")
                        }
                    }
                    Spacer()
                    if let date = plaintext.observedDate {
                        HStack(spacing: 3) {
                            Text("Updated")
                            Text(date, style: .relative)
                            Text("ago")
                        }
                        .font(.caption2).foregroundStyle(.secondary)
                    } else {
                        Link("Sessions", destination: SupervisorLink.url())
                    }
                }
                .font(.caption.weight(.semibold))
            } else {
                Text(SupervisorActivityPlaintext.unreadableLine).font(.subheadline).foregroundStyle(.secondary)
            }
        }
        .padding(compact ? 0 : 14)
    }

    private func symbol(_ group: String) -> String {
        switch group {
        case "you": return "person.fill.questionmark"
        case "blocked": return "exclamationmark.octagon"
        case "working": return "bolt.fill"
        default: return "hourglass"
        }
    }

    private func color(_ group: String) -> Color {
        switch group {
        case "you": return .orange
        case "blocked": return .red
        case "working": return .green
        default: return .indigo
        }
    }
}
