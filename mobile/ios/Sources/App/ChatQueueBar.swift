import SwiftUI
import SupervisorChannelsKit

/// BoB-style stacked queue tray (PR 4). Shows up to 3 queued rows directly with
/// quote previews, inline `Send now` and `×` remove buttons, and a `Show all`
/// expand toggle for 4+ items. Keeps inline editing and full details sheet.
struct ChatQueueBar: View {
    static let maxVisibleRowsCollapsed = 3

    static func visibleItems<T>(_ items: [T], expanded: Bool) -> [T] {
        if expanded || items.count <= maxVisibleRowsCollapsed { return items }
        return Array(items.prefix(maxVisibleRowsCollapsed))
    }

    let conversation: ChatConversation
    @State private var expanded = false
    @State private var details: Details?
    @FocusState private var queuedEditFocused: Bool

    private struct Details: Identifiable { let id: UUID }

    var body: some View {
        let items = conversation.queuedSubmissions
        let ids = items.map(\.id)
        Group {
            if let editing = conversation.editingQueuedID, let item = conversation.queue.item(editing) {
                queuedEditor(item)
            } else if !items.isEmpty {
                stackedTray(items)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat-queue")
        .onChange(of: ids, initial: true) { _, new in
            if let details, !new.contains(details.id) { self.details = nil }
            if new.count <= Self.maxVisibleRowsCollapsed { expanded = false }
        }
        .sheet(item: $details, onDismiss: {
            queuedEditFocused = conversation.editingQueuedID != nil
        }) { target in
            ChatQueueDetails(conversation: conversation, id: target.id)
                .presentationDragIndicator(.visible)
        }
    }

    private func stackedTray(_ items: [QueuedChatSubmission]) -> some View {
        let shown = Self.visibleItems(items, expanded: expanded)
        let noun = items.count == 1 ? "message" : "messages"
        return VStack(alignment: .leading, spacing: 6) {
            Text("\(items.count) \(noun) queued · each sends after Supervisor finishes, in order")
                .font(.caption2.weight(.medium))
                .foregroundStyle(Theme.muted)
                .padding(.horizontal, 2)
                .accessibilityIdentifier("chat-queue-header")

            ForEach(Array(shown.enumerated()), id: \.element.id) { index, item in
                stackedRow(item, index: index)
            }

            if items.count > Self.maxVisibleRowsCollapsed {
                Button {
                    withAnimation(.easeInOut(duration: 0.16)) {
                        expanded.toggle()
                    }
                } label: {
                    Text(expanded ? "Show fewer" : "Show all (\(items.count))")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Theme.live)
                        .padding(.horizontal, 4)
                        .padding(.vertical, 2)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("chat-queue-show-all")
            }
        }
        .padding(10)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
        }
    }

    private func stackedRow(_ item: QueuedChatSubmission, index: Int) -> some View {
        let warning = item.origin?.error != nil || item.sendNow?.isError == true
        let previewLabel = ReplySpan.queuePreviewLabel(
            spans: item.payload.replySpans,
            fallbackText: item.text
        )
        let canSend = conversation.canSendQueuedNow(id: item.id)
        let canRemove = !conversation.parallelRequests.contains(item.requestID)
            && item.origin?.heldBy == nil
            && conversation.editingQueuedID == nil
        return HStack(spacing: 8) {
            Button {
                details = Details(id: item.id)
            } label: {
                HStack(spacing: 8) {
                    Text(index == 0 ? "Next" : "\(index + 1)")
                        .font(.caption2.weight(.semibold).monospacedDigit())
                        .foregroundStyle(index == 0 ? Theme.live : Theme.muted)
                        .frame(minWidth: 28, alignment: .leading)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(previewLabel)
                            .font(.footnote)
                            .foregroundStyle(Theme.ink)
                            .lineLimit(1)
                            .truncationMode(.tail)
                        if let note = summary(item) {
                            Text(note)
                                .font(.caption2)
                                .foregroundStyle(warning ? Theme.caution : Theme.muted)
                                .lineLimit(1)
                        }
                    }
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Queued message \(index + 1): \(previewLabel)")
            .accessibilityHint("Opens full message and edit actions.")
            .accessibilityIdentifier("chat-queued-text")

            Button("Send now") {
                Task {
                    guard conversation.canSendQueuedNow(id: item.id) else { return }
                    await conversation.sendQueuedNow(id: item.id)
                }
            }
            .font(.caption.weight(.semibold))
            .foregroundStyle(canSend ? Theme.live : Theme.muted)
            .buttonStyle(.plain)
            .disabled(!canSend)
            .accessibilityIdentifier("chat-queued-inline-send-\(index)")

            Button {
                guard canRemove else { return }
                conversation.removeQueuedSubmission(id: item.id)
            } label: {
                Image(systemName: "xmark")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(canRemove ? Theme.muted : Theme.muted.opacity(0.4))
                    .frame(width: 28, height: 28)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(!canRemove)
            .accessibilityLabel("Remove queued message")
            .accessibilityIdentifier("chat-queued-inline-remove-\(index)")
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .background(Theme.canvas.opacity(0.65), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    }

    private func summary(_ item: QueuedChatSubmission) -> String? {
        if let error = item.origin?.error { return error }
        if let state = item.sendNow { return state.label }
        if conversation.parallelRequests.contains(item.requestID) { return "Starting…" }
        if let editor = item.origin?.heldBy { return "Editing on \(editor)" }
        if let origin = item.origin, origin.pendingUpload {
            return origin.uploadAttempted ? "Checking delivery…" : "Waiting for connection"
        }
        if let origin = item.origin, !origin.mine { return "From \(origin.sourceName ?? "another device")" }
        return nil
    }

    // Inline editor. Return adds a line; only Save changes the message, and
    // Save never sends it -- the queue continues by itself afterwards.
    private func queuedEditor(_ item: QueuedChatSubmission) -> some View {
        @Bindable var conversation = conversation
        return VStack(alignment: .leading, spacing: 6) {
            TextField("Queued message", text: $conversation.queuedEditDraft, axis: .vertical)
                .font(Theme.Typography.caption)
                .lineLimit(1...6)
                .focused($queuedEditFocused)
                .accessibilityLabel("Edit queued message")
                .accessibilityIdentifier("chat-queued-edit-field")
            HStack {
                Text("The queue waits here until you save.")
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
                Spacer()
                Button("Cancel", role: .cancel) {
                    conversation.cancelQueuedEdit()
                    queuedEditFocused = false
                }
                .font(.caption.weight(.semibold))
                .keyboardShortcut(.cancelAction)
                .accessibilityIdentifier("chat-queued-cancel")
                Button("Save") {
                    if conversation.saveQueuedEdit() { queuedEditFocused = false }
                }
                .font(.caption.weight(.semibold))
                .buttonStyle(.borderedProminent)
                .tint(Theme.live)
                .keyboardShortcut(.return, modifiers: .command)
                .disabled(conversation.queuedEditDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && item.attachments.isEmpty)
                .accessibilityHint("Saves the change. It does not send.")
                .accessibilityIdentifier("chat-queued-save")
            }
        }
        .padding(10)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Theme.live.opacity(0.6), lineWidth: 1))
    }
}

// Keep the sheet pinned to an immutable ID. A refresh can remove or reorder
// messages under it; actions must never transfer to the next preview.
private struct ChatQueueDetails: View {
    let conversation: ChatConversation
    let id: UUID
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            if let item = conversation.queue.item(id) {
                List {
                    Section {
                        if !item.payload.replySpans.isEmpty {
                            VStack(alignment: .leading, spacing: 4) {
                                ForEach(item.payload.replySpans) { span in
                                    Text(ReplySpan.queuePreviewLabel(spans: [span], fallbackText: ""))
                                        .font(.caption)
                                        .foregroundStyle(Theme.live)
                                }
                            }
                        }
                        Text(item.text).textSelection(.enabled)
                            .accessibilityIdentifier("chat-queued-full-text")
                        if !item.attachments.isEmpty {
                            Label("\(item.attachments.count) attached", systemImage: "paperclip")
                        }
                        status(item)
                    }
                    Section { actions(item) }
                    if let running = conversation.hubRunning, running.mine != true {
                        Section("Running now from \(running.source?.name ?? "another device")") {
                            Text(running.text).accessibilityIdentifier("chat-queue-running")
                        }
                    }
                }
                .navigationTitle("Queued message")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Done") { dismiss() }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func status(_ item: QueuedChatSubmission) -> some View {
        if let origin = item.origin {
            let notes = [
                origin.mine ? nil : "From \(origin.sourceName ?? "another device")",
                origin.heldBy.map { "Being edited on \($0)" },
                origin.pendingUpload && origin.error == nil
                    ? (origin.uploadAttempted ? "Checking whether main got this; Edit opens once it answers" : "Not on main yet; sends when connected") : nil
            ].compactMap { $0 }
            if !notes.isEmpty {
                Text(notes.joined(separator: " · "))
                    .font(.footnote)
                    .foregroundStyle(Theme.muted)
                    .accessibilityIdentifier("chat-queued-origin")
            }
            if let error = origin.error {
                Text(error).foregroundStyle(Theme.caution)
                    .accessibilityIdentifier("chat-queued-error")
            }
        }
        if let state = item.sendNow {
            Text(state.label)
                .font(.footnote)
                .foregroundStyle(state.isError ? Theme.caution : Theme.muted)
                .accessibilityIdentifier("chat-queued-status")
        }
    }

    @ViewBuilder
    private func actions(_ item: QueuedChatSubmission) -> some View {
        let starting = conversation.parallelRequests.contains(item.requestID)
        let editable = !starting && item.origin?.heldBy == nil && conversation.editingQueuedID == nil
        Button("Edit", systemImage: "pencil") {
            if conversation.beginEditingQueued(id: id) { dismiss() }
        }
        .disabled(!editable)
        .accessibilityIdentifier("chat-queued-edit")

        Button(conversation.isSending || conversation.hubRunning != nil ? "Interrupt & send" : "Send now",
               systemImage: "arrow.up.circle") {
            Task {
                guard conversation.canSendQueuedNow(id: id) else { return }
                await conversation.sendQueuedNow(id: id)
            }
        }
        .disabled(!conversation.canSendQueuedNow(id: id))
        .accessibilityIdentifier("chat-queued-send-now")

        if conversation.canRunQueuedInParallel(id: id) || starting {
            Button(starting ? "Starting…" : "Run in parallel", systemImage: "arrow.triangle.branch") {
                Task { await conversation.runQueuedInParallel(id: id) }
            }
            .disabled(starting)
            .accessibilityHint("Keeps the primary reply running.")
            .accessibilityIdentifier("chat-queued-parallel")
        }
        if conversation.queuedSubmissions.lazy.filter({ conversation.canRunQueuedInParallel(id: $0.id) }).prefix(2).count > 1 {
            Button("Run all in parallel", systemImage: "arrow.triangle.branch") {
                Task { await conversation.runAllQueuedInParallel() }
            }
            .disabled(!conversation.parallelRequests.isEmpty || conversation.editingQueuedID != nil)
            .accessibilityIdentifier("chat-queue-run-all-parallel")
        }
        Button("Remove from queue", systemImage: "trash", role: .destructive) {
            guard let current = conversation.queue.item(id), current.origin?.heldBy == nil else { return }
            conversation.removeQueuedSubmission(id: id)
        }
        .disabled(!editable)
        .accessibilityIdentifier("chat-queued-remove")
    }
}
