import SwiftUI
import SupervisorChannelsKit

// Browsing is local: a swipe never changes dispatch order or acquires an edit hold.
struct ChatQueueBar: View {
    let conversation: ChatConversation
    @Environment(\.layoutDirection) private var layoutDirection
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var selected: UUID?
    @State private var details: Details?
    @FocusState private var queuedEditFocused: Bool

    private struct Details: Identifiable { let id: UUID }

    var body: some View {
        let items = conversation.queuedSubmissions
        let ids = items.map(\.id)
        Group {
            if let editing = conversation.editingQueuedID, let item = conversation.queue.item(editing) {
                queuedEditor(item)
            } else if let item = items.first(where: { $0.id == selected }) ?? items.first,
                      let index = ids.firstIndex(of: item.id) {
                bar(item, index: index, count: items.count)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat-queue")
        .onChange(of: ids, initial: true) { old, new in
            selected = ChatQueuePaging.selection(selected, from: old, to: new, editing: conversation.editingQueuedID)
            if let details, !new.contains(details.id) { self.details = nil }
        }
        .sheet(item: $details, onDismiss: {
            queuedEditFocused = conversation.editingQueuedID != nil
        }) { target in
            ChatQueueDetails(conversation: conversation, id: target.id)
                .presentationDragIndicator(.visible)
        }
    }

    private func move(from id: UUID, by step: Int) {
        let items = conversation.queuedSubmissions
        guard step != 0, details == nil, conversation.editingQueuedID == nil,
              let index = items.firstIndex(where: { $0.id == id }),
              items.indices.contains(index + step) else { return }
        withAnimation(reduceMotion ? nil : .snappy(duration: 0.2)) {
            selected = items[index + step].id
        }
    }

    private func bar(_ item: QueuedChatSubmission, index: Int, count: Int) -> some View {
        HStack(spacing: 0) {
            Button {
                details = Details(id: item.id)
            } label: {
                preview(item, position: index + 1, count: count)
            }
            .accessibilityLabel("Queued message \(index + 1) of \(count): \(item.text)")
            .accessibilityValue(summary(item) ?? "")
            .accessibilityHint("Opens full message and queue actions.")
            .accessibilityIdentifier("chat-queued-text")
            if count > 1 {
                Divider().frame(height: 22)
                arrow(forward: false, id: item.id).disabled(index == 0)
                arrow(forward: true, id: item.id).disabled(index == count - 1)
            }
        }
        .buttonStyle(.plain)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
        }
        .contentShape(Rectangle())
        .highPriorityGesture(
            DragGesture(minimumDistance: 24).onEnded { drag in
                let step = ChatQueuePaging.swipeStep(drag.translation, rightToLeft: layoutDirection == .rightToLeft)
                move(from: item.id, by: step)
            },
            including: count > 1 ? .all : .subviews
        )
    }

    private func arrow(forward: Bool, id: UUID) -> some View {
        Button {
            move(from: id, by: forward ? 1 : -1)
        } label: {
            Image(systemName: forward ? "chevron.forward" : "chevron.backward")
                .font(.footnote.weight(.semibold))
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .accessibilityLabel(forward ? "Next queued message" : "Previous queued message")
        .accessibilityIdentifier(forward ? "chat-queue-next" : "chat-queue-previous")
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

    private func preview(_ item: QueuedChatSubmission, position: Int, count: Int) -> some View {
        let warning = item.origin?.error != nil || item.sendNow?.isError == true
        return HStack(spacing: 9) {
            if item.sendNow == .requesting {
                ProgressView().controlSize(.small)
            } else {
                Image(systemName: warning ? "exclamationmark.circle" : "clock")
                    .foregroundStyle(warning ? Theme.caution : Theme.live)
            }
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 5) {
                    Text(count > 1 ? "Queued \(position) of \(count)" : "Queued")
                        .fontWeight(.semibold)
                        .monospacedDigit()
                        .foregroundStyle(Theme.live)
                        .layoutPriority(1)
                    if !item.attachments.isEmpty {
                        Image(systemName: "paperclip")
                        Text("\(item.attachments.count)")
                    }
                    if let note = summary(item) {
                        Text(note).foregroundStyle(warning ? Theme.caution : Theme.muted)
                    }
                }
                .font(.caption)
                Text(item.text)
                    .font(.footnote)
                    .foregroundStyle(Theme.ink)
                    .id(item.id)
                    .transition(.opacity)
            }
            .lineLimit(1)
            .frame(maxWidth: .infinity, alignment: .leading)
            Image(systemName: "ellipsis")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(Theme.muted)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .frame(minHeight: 44)
        .contentShape(Rectangle())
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
