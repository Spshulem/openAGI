import SupervisorChannelsKit
import SwiftUI
import WidgetKit

// Complications and the Smart Stack: what needs you, what is running, what
// waits on CI. Shows the counts the Watch app last got from the phone and
// opens the Watch app; deciding happens there.
@main
struct OpenAGIWatchWidgetBundle: WidgetBundle {
    var body: some Widget { OpenAGIWatchGlanceWidget() }
}

struct OpenAGIWatchGlanceWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: WatchGlanceFile.kind, provider: WatchGlanceProvider()) { entry in
            WatchGlanceView(entry: entry)
                .containerBackground(.fill.tertiary, for: .widget)
        }
        .configurationDisplayName("OpenAGI")
        .description("What needs you, what's running and what's in CI.")
        .supportedFamilies([.accessoryCircular, .accessoryCorner, .accessoryRectangular, .accessoryInline])
    }
}

struct WatchGlanceEntry: TimelineEntry {
    let date: Date
    let glance: SupervisorGlance?
}

struct WatchGlanceProvider: TimelineProvider {
    static let sample = SupervisorGlance(needsYou: 2, running: 4, waitingCi: 1, total: 8, topDecision: "Merge PR #482?", observedAt: Date())

    func placeholder(in context: Context) -> WatchGlanceEntry { WatchGlanceEntry(date: Date(), glance: Self.sample) }

    func getSnapshot(in context: Context, completion: @escaping (WatchGlanceEntry) -> Void) {
        completion(WatchGlanceEntry(date: Date(), glance: context.isPreview ? Self.sample : WatchGlanceFile.load()))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<WatchGlanceEntry>) -> Void) {
        let now = Date()
        let glance = WatchGlanceFile.load()
        // The Watch app reloads on every change; the later entry lets the
        // complication mark itself out of date when nothing new arrived.
        completion(Timeline(entries: [WatchGlanceEntry(date: now, glance: glance),
                                      WatchGlanceEntry(date: now.addingTimeInterval(SupervisorGlance.staleAfter), glance: glance)],
                            policy: .never))
    }
}

struct WatchGlanceView: View {
    let entry: WatchGlanceEntry
    @Environment(\.widgetFamily) private var family

    private var stale: Bool { entry.glance?.isStale(now: entry.date) ?? true }

    var body: some View {
        let glance = entry.glance
        switch family {
        case .accessoryCircular:
            ZStack {
                AccessoryWidgetBackground()
                VStack(spacing: -2) {
                    Image(systemName: "binoculars.fill").font(.system(size: 11))
                    Text(glance.map { "\($0.needsYou)" } ?? "–").font(.system(size: 20, weight: .bold, design: .rounded)).widgetAccentable()
                }
                .foregroundStyle(stale ? Color.secondary : (glance?.needsAttention == true ? Color.orange : Color.primary))
            }
            .accessibilityLabel(label(glance))
        case .accessoryCorner:
            Text(glance.map { "\($0.needsYou)" } ?? "–")
                .font(.system(size: 22, weight: .bold, design: .rounded))
                .foregroundStyle(stale ? Color.secondary : (glance?.needsAttention == true ? Color.orange : Color.primary))
                .widgetLabel { Text(glance.map { stale ? "Not updated" : "\($0.running) running · \($0.waitingCi) CI" } ?? "OpenAGI") }
                .accessibilityLabel(label(glance))
        case .accessoryInline:
            Text(glance.map { stale ? "OpenAGI: not updated" : $0.shortLine } ?? "OpenAGI")
        default:
            VStack(alignment: .leading, spacing: 1) {
                Label("OpenAGI", systemImage: "binoculars.fill").font(.headline).widgetAccentable()
                if let glance {
                    Text(glance.countsLine).font(.caption).lineLimit(2)
                    if let decision = glance.topDecision, glance.needsYou > 0, !stale {
                        Text(decision).font(.caption2).foregroundStyle(.secondary).lineLimit(1).privacySensitive()
                    }
                    if stale {
                        Text("Updated \(glance.observedAt, style: .relative) ago").font(.caption2).foregroundStyle(.secondary)
                    }
                } else {
                    Text("Open OpenAGI on your iPhone").font(.caption).foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func label(_ glance: SupervisorGlance?) -> String {
        guard let glance else { return "OpenAGI: no counts yet" }
        return stale ? "OpenAGI counts are out of date" : glance.countsLine
    }
}
