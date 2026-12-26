import Foundation
import SwiftUI

/// Pure triage split helper for the Mac Today destination (backed by PR 3a
/// `triageCategory` on `GET /tasks`).
enum MacTaskTriageSplit {
  static func activeUserTasks(from tasks: [MacTaskItem]) -> [MacTaskItem] {
    tasks.filter { task in
      let queue = (task.queue ?? "user").lowercased()
      let status = task.status.lowercased()
      return queue == "user" && status != "completed" && status != "cancelled"
    }
  }

  static func toDecideTasks(from tasks: [MacTaskItem]) -> [MacTaskItem] {
    activeUserTasks(from: tasks).filter { $0.triageCategory == "today_decide" }
  }

  static func errandTasks(from tasks: [MacTaskItem]) -> [MacTaskItem] {
    activeUserTasks(from: tasks).filter { $0.triageCategory != "today_decide" }
  }

  /// Four primary sidebar destinations in agreed order.
  static let primaryDestinationIDs: [String] = [
    "nav:needsYou",
    "nav:projects",
    "nav:general",
    "nav:tasks"
  ]

  /// Secondary system destinations housed in the collapsible `System` footer.
  static let systemDestinationIDs: [String] = [
    "nav:schedules",
    "nav:hosts",
    "nav:activity"
  ]
}

/// Subscribes to `GET /fleet/api/threads/:key/live` for the open Mac thread
/// and renders live tool step + elapsed timer + throttled plain-text tail
/// without re-parsing Markdown on every token.
struct MacThreadLiveTailView: View {
  let threadKey: String
  let afterSeq: Int?
  let onMessageCommitted: () -> Void

  @ObservedObject private var appearance = WorkspaceAppearanceStore.shared
  @State private var statusText: String? = nil
  @State private var activeTool: String? = nil
  @State private var startedAt: Date? = nil
  @State private var streamingTailText: String = ""

  var body: some View {
    let show = activeTool != nil || !streamingTailText.isEmpty
    Group {
      if show {
        VStack(alignment: .leading, spacing: 6) {
          HStack(spacing: 8) {
            Circle()
              .fill(appearance.accent)
              .frame(width: 7, height: 7)
            Text(statusText?.capitalized ?? "Running")
              .font(.system(size: 11.5, weight: .semibold))
              .foregroundStyle(appearance.ink)
            if let startedAt {
              Text(startedAt, style: .timer)
                .font(.system(size: 11).monospacedDigit())
                .foregroundStyle(appearance.muted)
            }
            if let activeTool, !activeTool.isEmpty {
              Text(activeTool)
                .font(.system(size: 11))
                .foregroundStyle(appearance.muted)
                .lineLimit(1)
                .truncationMode(.middle)
            }
            Spacer(minLength: 0)
          }
          if !streamingTailText.isEmpty {
            Text(streamingTailText)
              .font(WorkspaceTheme.Typography.body)
              .foregroundStyle(appearance.ink)
              .textSelection(.enabled)
              .frame(maxWidth: .infinity, alignment: .leading)
          }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(appearance.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: 8, style: .continuous)
            .strokeBorder(appearance.accentBorder, lineWidth: 0.6)
        )
      }
    }
    .task(id: threadKey) {
      statusText = nil
      activeTool = nil
      startedAt = nil
      streamingTailText = ""
      var buffer = ""
      var lastFlush = Date.distantPast
      let stream = FleetConsumer.shared.threadLiveStream(key: threadKey, afterSeq: afterSeq, limit: 40)
      do {
        for try await event in stream {
          if Task.isCancelled { break }
          guard let data = event.data.data(using: .utf8),
                let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            continue
          }
          switch event.name {
          case "delta":
            if let text = json["text"] as? String, !text.isEmpty {
              buffer.append(text)
              if startedAt == nil { startedAt = Date() }
              if statusText == nil || statusText == "idle" { statusText = "running" }
              let now = Date()
              if now.timeIntervalSince(lastFlush) >= 0.1 {
                streamingTailText = buffer
                lastFlush = now
              }
            }
          case "tool_step":
            let name = (json["toolName"] as? String) ?? "tool"
            let target = (json["target"] as? String) ?? ""
            activeTool = target.isEmpty ? name : "\(name) · \(target)"
            if startedAt == nil { startedAt = Date() }
            if statusText == nil || statusText == "idle" { statusText = "running" }
          case "message":
            buffer = ""
            streamingTailText = ""
            lastFlush = Date.distantPast
            onMessageCommitted()
          case "state":
            let next = json["status"] as? String
            statusText = next
            if next == "idle" || next == "done" {
              buffer = ""
              streamingTailText = ""
              activeTool = nil
              startedAt = nil
            }
          case "heartbeat":
            if !buffer.isEmpty && streamingTailText != buffer {
              streamingTailText = buffer
              lastFlush = Date()
            }
          default:
            break
          }
        }
      } catch {
        // Silent fallback to FleetConsumer polling when SSE closes or isn't supported.
      }
    }
  }
}

/// One-time review sheet for clearing stale background agent tasks with
/// explicit owner confirmation (`POST /tasks/agent-cleanup`, `confirmed: true`).
struct MacAgentTaskCleanupSheet: View {
  let preview: MacStaleAgentTasksCleanupPreview
  let onConfirm: ([String]) async -> Int?
  let onCancel: () -> Void

  @State private var selectedIDs: Set<String>
  @State private var clearing = false
  @State private var errorMessage: String? = nil

  init(
    preview: MacStaleAgentTasksCleanupPreview,
    onConfirm: @escaping ([String]) async -> Int?,
    onCancel: @escaping () -> Void
  ) {
    self.preview = preview
    self.onConfirm = onConfirm
    self.onCancel = onCancel
    _selectedIDs = State(initialValue: Set(preview.tasks.map(\.id)))
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text("Clear old agent tasks")
        .font(.headline)
      Text("These \(preview.count) background agent tasks have been idle for over \(preview.maxAgeDays) days. Uncheck anything you want to keep. Actively leased tasks are never included.")
        .font(.callout)
        .foregroundStyle(.secondary)
      if let errorMessage {
        Text(errorMessage)
          .font(.callout)
          .foregroundStyle(.red)
      }
      ScrollView {
        VStack(alignment: .leading, spacing: 6) {
          ForEach(preview.tasks) { task in
            Toggle(isOn: Binding(
              get: { selectedIDs.contains(task.id) },
              set: { on in
                if on { selectedIDs.insert(task.id) } else { selectedIDs.remove(task.id) }
              }
            )) {
              VStack(alignment: .leading, spacing: 1) {
                Text(task.title).font(.body)
                if let updated = task.updatedAt, !updated.isEmpty {
                  Text(updated).font(.caption).foregroundStyle(.secondary)
                }
              }
            }
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
      }
      .frame(minHeight: 160, maxHeight: 320)
      HStack {
        Spacer()
        Button("Cancel", action: onCancel)
        Button(clearing ? "Clearing…" : "Clear \(selectedIDs.count)") {
          Task {
            clearing = true
            errorMessage = nil
            defer { clearing = false }
            let result = await onConfirm(Array(selectedIDs))
            if result == nil {
              errorMessage = "Couldn't clear selected agent tasks. Nothing was removed."
            }
          }
        }
        .keyboardShortcut(.defaultAction)
        .disabled(clearing || selectedIDs.isEmpty)
      }
    }
    .padding(20)
    .frame(width: 480)
  }
}
