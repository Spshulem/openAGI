import ActivityKit
import AppIntents
import SwiftUI
import WidgetKit

// Redesigned Live Activity: crisp 1-card spotlight with interactive safe
// AppIntent actions, meaningful context (no placeholder "your answer" lines),
// and zero duplicated counts or truncated headers.
struct SupervisorLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: SupervisorActivityAttributes.self) { context in
            let plaintext = Self.open(context.state)
            let targetURL = SupervisorLink.url(
                threadKey: plaintext?.topThreadKey ?? plaintext?.rows.first?.key,
                questionID: plaintext?.topQuestionId ?? plaintext?.rows.first?.questionId
            )
            SupervisorSpotlightView(plaintext: plaintext, stale: context.isStale, isExpandedIsland: false)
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
                    HStack(spacing: 5) {
                        Circle()
                            .fill(stale ? Color.secondary : leadingTint(for: plaintext))
                            .frame(width: 7, height: 7)
                        Text(leadingStatusLabel(for: plaintext, stale: stale))
                            .font(.caption.weight(.semibold))
                            .lineLimit(1)
                    }
                }
                DynamicIslandExpandedRegion(.trailing) {
                    if stale {
                        Image(systemName: "wifi.exclamationmark")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    } else if let badge = trailingBadge(for: plaintext) {
                        HStack(spacing: 4) {
                            Image(systemName: badge.symbol)
                                .font(.caption2.weight(.semibold))
                            Text(badge.text)
                                .font(.caption.weight(.bold).monospacedDigit())
                        }
                        .foregroundStyle(badge.color)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(badge.color.opacity(0.18), in: Capsule())
                    }
                }
                DynamicIslandExpandedRegion(.bottom) {
                    SupervisorSpotlightView(plaintext: plaintext, stale: context.isStale, isExpandedIsland: true)
                }
            } compactLeading: {
                if stale {
                    Image(systemName: "wifi.exclamationmark").foregroundStyle(.secondary)
                } else if let you = plaintext?.counts.you, you > 0 {
                    Label("\(you)", systemImage: "person.fill.questionmark")
                        .font(.caption2.weight(.bold).monospacedDigit())
                        .foregroundStyle(.orange)
                } else if let blocked = plaintext?.counts.blocked, blocked > 0 {
                    Label("\(blocked)", systemImage: "exclamationmark.octagon")
                        .font(.caption2.weight(.bold).monospacedDigit())
                        .foregroundStyle(.red)
                } else if let working = plaintext?.counts.working, working > 0 {
                    Image(systemName: "bolt.fill").foregroundStyle(.green)
                } else {
                    Image(systemName: "sparkles").foregroundStyle(.secondary)
                }
            } compactTrailing: {
                if let working = plaintext?.counts.working, working > 0 {
                    Text("\(working)")
                        .font(.caption2.weight(.bold).monospacedDigit())
                        .foregroundStyle(stale ? Color.secondary : Color.green)
                }
            } minimal: {
                if stale {
                    Image(systemName: "wifi.exclamationmark")
                } else if let count = plaintext?.counts.you, count > 0 {
                    Text("\(count)")
                        .font(.caption2.weight(.bold).monospacedDigit())
                        .foregroundStyle(.orange)
                } else if let count = plaintext?.counts.blocked, count > 0 {
                    Text("\(count)")
                        .font(.caption2.weight(.bold).monospacedDigit())
                        .foregroundStyle(.red)
                } else {
                    Image(systemName: "bolt.fill").foregroundStyle(.green)
                }
            }
            .widgetURL(targetURL)
        }
    }

    static func open(_ state: SupervisorActivityAttributes.ContentState) -> SupervisorActivityPlaintext? {
        SupervisorActivityPlaintext.open(sealed: state.sealed, key: PushKeyStore.load())
    }

    private func leadingStatusLabel(for plaintext: SupervisorActivityPlaintext?, stale: Bool) -> String {
        if stale { return "Paused" }
        guard let counts = plaintext?.counts else { return "Sessions" }
        if counts.working > 0 && counts.you == 0 { return "Working" }
        if counts.you > 0 { return "Needs you" }
        if counts.blocked > 0 { return "Blocked" }
        if counts.waiting > 0 { return "Waiting" }
        return "All clear"
    }

    private func leadingTint(for plaintext: SupervisorActivityPlaintext?) -> Color {
        guard let counts = plaintext?.counts else { return .secondary }
        if counts.you > 0 { return .orange }
        if counts.blocked > 0 { return .red }
        if counts.working > 0 { return .green }
        return .indigo
    }

    private func trailingBadge(for plaintext: SupervisorActivityPlaintext?) -> (symbol: String, text: String, color: Color)? {
        guard let counts = plaintext?.counts else { return nil }
        if counts.you > 0 {
            return ("person.fill.questionmark", "\(counts.you)", .orange)
        }
        if counts.blocked > 0 {
            return ("exclamationmark.octagon", "\(counts.blocked)", .red)
        }
        if counts.working > 0 {
            return ("bolt.fill", "\(counts.working) active", .green)
        }
        if counts.waiting > 0 {
            return ("hourglass", "\(counts.waiting)", .indigo)
        }
        return nil
    }
}

private struct SupervisorSpotlightView: View {
    let plaintext: SupervisorActivityPlaintext?
    let stale: Bool
    let isExpandedIsland: Bool

    private var outdated: Bool { stale || plaintext?.isOutdated() != false }

    var body: some View {
        VStack(alignment: .leading, spacing: isExpandedIsland ? 8 : 10) {
            if let plaintext, let lead = plaintext.rows.first {
                if !isExpandedIsland {
                    headerRow(plaintext)
                }

                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        if let project = lead.project, !project.isEmpty {
                            Text(project)
                                .font(.caption2.weight(.semibold))
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(groupColor(lead.group).opacity(0.18), in: Capsule())
                                .foregroundStyle(outdated ? Color.secondary : groupColor(lead.group))
                                .lineLimit(1)
                        }
                        if !outdated, lead.group == "working", let since = lead.sinceDate {
                            Spacer(minLength: 4)
                            Text(since, style: .timer)
                                .font(.caption2.weight(.medium).monospacedDigit())
                                .foregroundStyle(.secondary)
                        } else if plaintext.counts.you > 1 && lead.group == "you" {
                            Spacer(minLength: 4)
                            Text("+\(plaintext.counts.you - 1) more")
                                .font(.caption2.weight(.semibold).monospacedDigit())
                                .foregroundStyle(.secondary)
                        }
                    }

                    Link(destination: SupervisorLink.url(threadKey: lead.key, questionID: lead.questionId)) {
                        Text(lead.title)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.primary)
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }

                    if let detail = lead.detailLine {
                        Text(detail)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }

                    if let done = lead.progressDone, let total = lead.progressTotal, total > 0 {
                        ProgressView(value: Double(min(done, total)), total: Double(total))
                            .tint(groupColor(lead.group))
                            .scaleEffect(x: 1, y: 0.75, anchor: .center)
                    }
                }

                actionBar(lead: lead, hasNext: plaintext.rows.count > 1)

                if !isExpandedIsland, plaintext.rows.count > 1, let next = plaintext.rows.dropFirst().first {
                    HStack(spacing: 5) {
                        Text("Next:")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.secondary)
                        Text(next.title)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }
            } else if let plaintext {
                if !isExpandedIsland {
                    headerRow(plaintext)
                }
                Text(outdated ? "Updates paused · Open OpenAGI to refresh" : "All agents are quiet")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            } else {
                Text(SupervisorActivityPlaintext.unreadableLine)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(isExpandedIsland ? EdgeInsets(top: 4, leading: 2, bottom: 2, trailing: 2) : EdgeInsets(top: 14, leading: 14, bottom: 14, trailing: 14))
    }

    private func headerRow(_ plaintext: SupervisorActivityPlaintext) -> some View {
        HStack(spacing: 6) {
            Circle()
                .fill(outdated ? Color.secondary : (plaintext.counts.you > 0 ? Color.orange : plaintext.counts.blocked > 0 ? Color.red : Color.green))
                .frame(width: 7, height: 7)
            Text(outdated ? "Updates paused" : plaintext.displayHeadline)
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
            Spacer(minLength: 4)
            if plaintext.counts.you > 0 {
                Label("\(plaintext.counts.you)", systemImage: "person.fill.questionmark")
                    .font(.caption.weight(.bold).monospacedDigit())
                    .foregroundStyle(.orange)
            } else if plaintext.counts.working > 0 {
                Label("\(plaintext.counts.working) active", systemImage: "bolt.fill")
                    .font(.caption.weight(.bold).monospacedDigit())
                    .foregroundStyle(.green)
            }
        }
    }

    @ViewBuilder
    private func actionBar(lead: SupervisorActivityPlaintext.Row, hasNext: Bool) -> some View {
        HStack(spacing: 8) {
            if lead.group == "you",
               lead.canQuickAct == true,
               let label = lead.primaryLabel,
               let op = lead.primaryOp,
               let val = lead.primaryValue {
                Button(intent: LiveActivityQuickActIntent(
                    cardId: lead.cardId ?? "",
                    questionId: lead.questionId,
                    op: op,
                    value: val
                )) {
                    Text(label)
                        .font(.caption.weight(.semibold))
                        .lineLimit(1)
                }
                .buttonStyle(.borderedProminent)
                .tint(groupColor(lead.group))
                .controlSize(.small)

                if op != "dismiss" && (lead.cardId != nil || lead.questionId != nil) {
                    Button(intent: LiveActivityQuickActIntent(
                        cardId: lead.cardId ?? "",
                        questionId: lead.questionId,
                        op: "dismiss",
                        value: "dismiss"
                    )) {
                        Text("Dismiss")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }
            } else {
                Link(destination: SupervisorLink.url(threadKey: lead.key, questionID: lead.questionId)) {
                    Label(lead.group == "you" || lead.group == "blocked" ? "Review" : "Open", systemImage: "arrow.up.forward.app")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.borderedProminent)
                .tint(groupColor(lead.group))
                .controlSize(.small)
            }

            Spacer(minLength: 4)

            if lead.group == "you", lead.canQuickAct == true {
                Link(destination: SupervisorLink.url(threadKey: lead.key, questionID: lead.questionId)) {
                    Text("Open")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.plain)
                .foregroundStyle(.secondary)
            }

            if hasNext {
                Button(intent: LiveActivityNextItemIntent()) {
                    Label("Next", systemImage: "chevron.right")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
            }
        }
    }

    private func groupColor(_ group: String) -> Color {
        switch group {
        case "you": return .orange
        case "blocked": return .red
        case "working": return .green
        default: return .indigo
        }
    }
}
