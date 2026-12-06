import SwiftUI

// The tools a reply used, said in a few plain words: "Used fleet status and
// web search (2)". A Paseo-style quiet row: one muted line under the reply's
// working state or above its text, opened to list each step.
enum ChatToolSummary {
    // "fleet_status" -> "fleet status"; an MCP tool ("mcp__github__search")
    // by its own name ("search").
    static func displayName(_ raw: String) -> String {
        var name = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if name.hasPrefix("mcp__"), let last = name.components(separatedBy: "__").last, !last.isEmpty { name = last }
        let words = name.replacingOccurrences(of: "_", with: " ").replacingOccurrences(of: "-", with: " ")
        return words.split(separator: " ").joined(separator: " ")
    }

    // Distinct tools in first-use order, with how often each ran.
    static func counts(_ steps: [ChatToolStep]) -> [(name: String, count: Int)] {
        var order: [String] = []
        var count: [String: Int] = [:]
        for step in steps {
            let name = displayName(step.name)
            guard !name.isEmpty else { continue }
            if count[name] == nil { order.append(name) }
            count[name, default: 0] += 1
        }
        return order.map { ($0, count[$0] ?? 0) }
    }

    // The steps the row shows: all of them once the reply is done; while it
    // streams, all but the one running now (the working line says that one).
    static func finishedSteps(_ message: ChatMessage) -> [ChatToolStep] {
        guard message.isStreaming, let last = message.tools.last,
              message.activity == ChatStatusFrame(stage: "tool", tool: last.name).activityLabel else { return message.tools }
        return Array(message.tools.dropLast())
    }

    static func stepIcon(_ step: ChatToolStep) -> String {
        if step.approval { return "hand.raised" }
        switch step.ok {
        case true?: return "checkmark"
        case false?: return "exclamationmark.triangle.fill"
        case nil: return "circle.dotted"
        }
    }

    // How a step went, for VoiceOver (and the step list's meaning).
    static func stepState(_ step: ChatToolStep) -> String {
        if step.approval { return ", asked for your OK" }
        switch step.ok {
        case true?: return ", done"
        case false?: return ", didn't work"
        case nil: return ""
        }
    }

    static func label(_ steps: [ChatToolStep]) -> String? {
        let tools = counts(steps)
        guard !tools.isEmpty else { return nil }
        let named = tools.map { $0.count > 1 ? "\($0.name) (\($0.count))" : $0.name }
        let shown: String
        switch named.count {
        case 1: shown = named[0]
        case 2, 3: shown = named.dropLast().joined(separator: ", ") + " and " + named[named.count - 1]
        default: shown = named.prefix(2).joined(separator: ", ") + " and \(named.count - 2) more"
        }
        let failed = steps.filter { $0.ok == false && !$0.approval }.count
        let asked = steps.filter(\.approval).count
        return "Used " + shown + (failed > 0 ? " · \(failed) didn't work" : "")
            + (asked > 0 ? " · \(asked) asked for your OK" : "")
    }
}

struct ChatToolsRow: View {
    let steps: [ChatToolStep]
    @State private var expanded = false

    var body: some View {
        if let label = ChatToolSummary.label(steps) {
            VStack(alignment: .leading, spacing: 0) {
                Button {
                    withAnimation(.snappy(duration: 0.2)) { expanded.toggle() }
                } label: {
                    HStack(spacing: Theme.Spacing.x2) {
                        Image(systemName: steps.contains { $0.ok == false && !$0.approval } ? "exclamationmark.triangle" : "wrench.and.screwdriver")
                            .font(.caption)
                            .frame(width: 18)
                        Text(label)
                            .font(.subheadline)
                            .lineLimit(1)
                            .truncationMode(.tail)
                        Image(systemName: "chevron.right")
                            .font(.caption2.weight(.semibold))
                            .rotationEffect(.degrees(expanded ? 90 : 0))
                        Spacer(minLength: 0)
                    }
                    .foregroundStyle(Theme.muted)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(label)
                .accessibilityValue(expanded ? "Shown" : "Hidden")
                .accessibilityHint(expanded ? "Hides the steps" : "Shows each step")
                .accessibilityIdentifier("chat-tools-row")

                if expanded {
                    VStack(alignment: .leading, spacing: Theme.Spacing.x1) {
                        ForEach(Array(steps.enumerated()), id: \.offset) { _, step in
                            HStack(spacing: Theme.Spacing.x2) {
                                Image(systemName: ChatToolSummary.stepIcon(step))
                                    .font(.caption2)
                                    .foregroundStyle(step.ok == false && !step.approval ? Theme.alert : Theme.muted)
                                    .frame(width: 18)
                                Text(ChatToolSummary.displayName(step.name) + (step.approval ? " · asked for your OK" : ""))
                                    .font(.footnote)
                                    .foregroundStyle(Theme.muted)
                                    .lineLimit(1)
                            }
                            .accessibilityElement(children: .combine)
                            .accessibilityLabel(ChatToolSummary.displayName(step.name) + ChatToolSummary.stepState(step))
                        }
                    }
                    .padding(.leading, Theme.Spacing.x2)
                    .overlay(alignment: .leading) {
                        Rectangle().fill(Theme.edge).frame(width: 1)
                    }
                    .padding(.bottom, Theme.Spacing.x1)
                    .accessibilityIdentifier("chat-tools-steps")
                }
            }
        }
    }
}
