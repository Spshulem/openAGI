import SupervisorChannelsKit
import SwiftUI
import WidgetKit

// What needs you, what is running, what waits on CI: on the Home Screen
// (small, medium) and the Lock Screen (circular, rectangular, inline). It
// shows the glance the app last stored and opens the Supervisor; deciding
// stays in the app and its notifications.
struct SupervisorGlanceWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: SupervisorGlanceKind.value, provider: SupervisorGlanceProvider()) { entry in
            SupervisorGlanceView(entry: entry)
                .containerBackground(.fill.tertiary, for: .widget)
                .widgetURL(SupervisorLink.url())
        }
        .configurationDisplayName("OpenAGI Glance")
        .description("What needs you, what's running and what's in CI.")
        .supportedFamilies([.systemSmall, .systemMedium, .accessoryCircular, .accessoryRectangular, .accessoryInline])
    }
}

struct SupervisorGlanceEntry: TimelineEntry {
    let date: Date
    let glance: SupervisorGlance?
}

struct SupervisorGlanceProvider: TimelineProvider {
    static let sample = SupervisorGlance(needsYou: 2, running: 4, waitingCi: 1, blocked: 0, total: 8,
                                         topDecision: "Merge PR #482?", observedAt: Date())

    func placeholder(in context: Context) -> SupervisorGlanceEntry {
        SupervisorGlanceEntry(date: Date(), glance: Self.sample)
    }

    func getSnapshot(in context: Context, completion: @escaping (SupervisorGlanceEntry) -> Void) {
        completion(SupervisorGlanceEntry(date: Date(), glance: context.isPreview ? Self.sample : SupervisorGlanceFile.load()))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<SupervisorGlanceEntry>) -> Void) {
        let now = Date()
        let glance = SupervisorGlanceFile.load()
        // The app reloads on every change; this later entry only lets the
        // widget say "updated an hour ago" when nothing new has arrived. It
        // lands when the stored glance actually turns stale.
        let staleAt = glance.map { $0.observedAt.addingTimeInterval(SupervisorGlance.staleAfter + 1) }
            ?? now.addingTimeInterval(SupervisorGlance.staleAfter)
        let entries = [SupervisorGlanceEntry(date: now, glance: glance),
                       SupervisorGlanceEntry(date: max(staleAt, now.addingTimeInterval(1)), glance: glance)]
        completion(Timeline(entries: entries, policy: .after(now.addingTimeInterval(30 * 60))))
    }
}

struct SupervisorGlanceView: View {
    let entry: SupervisorGlanceEntry
    @Environment(\.widgetFamily) private var family

    private var stale: Bool { entry.glance?.isStale(now: entry.date) ?? true }

    var body: some View {
        if let glance = entry.glance {
            switch family {
            case .accessoryInline:
                Label(stale ? "OpenAGI: not updated" : glance.shortLine, systemImage: "binoculars")
            case .accessoryCircular:
                ZStack {
                    AccessoryWidgetBackground()
                    VStack(spacing: 0) {
                        Text("\(glance.needsYou)").font(.title2.weight(.bold)).widgetAccentable()
                        Text("need you").font(.system(size: 9)).foregroundStyle(.secondary)
                    }
                }
                .accessibilityLabel(stale ? "OpenAGI glance is out of date" : glance.countsLine)
            case .accessoryRectangular:
                VStack(alignment: .leading, spacing: 2) {
                    Label("OpenAGI", systemImage: "binoculars").font(.headline).widgetAccentable()
                    Text(glance.countsLine).font(.caption).lineLimit(2)
                    if stale { updated(glance) }
                }
            case .systemMedium:
                VStack(alignment: .leading, spacing: 8) {
                    header
                    HStack(spacing: 14) {
                        count(glance.needsYou, "Need you", .orange)
                        count(glance.running, "Running", .green)
                        count(glance.waitingCi, "In CI", .blue)
                        count(glance.blocked, "Blocked", .red)
                    }
                    if let decision = glance.topDecision, glance.needsYou > 0 {
                        Text(decision).font(.caption).lineLimit(1).privacySensitive()
                    }
                    updated(glance)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            default:
                VStack(alignment: .leading, spacing: 6) {
                    header
                    count(glance.needsYou, glance.needsYou == 1 ? "Needs you" : "Need you", .orange)
                    Text("\(glance.running) running · \(glance.waitingCi) in CI").font(.caption).foregroundStyle(.secondary)
                    Spacer(minLength: 0)
                    updated(glance)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        } else {
            VStack(alignment: .leading, spacing: 4) {
                if family != .accessoryInline && family != .accessoryCircular { header }
                Text("Open OpenAGI to see your agents").font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    private var header: some View {
        Label("OpenAGI", systemImage: "binoculars").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
    }

    private func count(_ value: Int, _ label: String, _ color: Color) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text("\(value)").font(.title.weight(.bold)).foregroundStyle(stale ? Color.secondary : (value > 0 ? color : .primary))
                .contentTransition(.numericText())
            Text(label).font(.caption2).foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .combine)
    }

    private func updated(_ glance: SupervisorGlance) -> some View {
        // One Text: a relative date alone in an HStack takes all the spare
        // width and pushes "ago" to the far edge.
        HStack(spacing: 3) {
            if stale { Image(systemName: "clock") }
            Text("Updated \(Text(glance.observedAt, style: .relative)) ago").lineLimit(1)
        }
        .font(.caption2).foregroundStyle(.secondary)
    }
}
