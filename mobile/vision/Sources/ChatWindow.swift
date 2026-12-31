import SupervisorChannelsKit
import SwiftUI

struct ChatWindow: View {
    @Environment(VisionModel.self) private var model
    @State private var draft = ""
    @State private var confirmsUnpair = false

    var body: some View {
        @Bindable var model = model
        NavigationSplitView {
            List {
                Section("Conversations") {
                    row(.supervisor, "Supervisor", "sparkles")
                    row(.agent, "Agent", "bubble.left.and.bubble.right")
                }
                if !model.cards.isEmpty {
                    Section("Needs you") {
                        ForEach(model.cards) { card in
                            Button { model.show(card) } label: {
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(card.headline).lineLimit(2)
                                    if let project = card.project {
                                        Text(project).font(.caption).foregroundStyle(.secondary)
                                    }
                                }
                            }
                            .accessibilityHint("Shows this decision with your agent")
                        }
                    }
                }
            }
            .navigationTitle("OpenAGI")
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu("Settings", systemImage: "gearshape") {
                        Toggle("Read replies aloud", isOn: $model.speaksReplies)
                        if !model.isDemo {
                            Section(model.serverName) {
                                Button("Disconnect…", systemImage: "xmark.circle", role: .destructive) { confirmsUnpair = true }
                            }
                        }
                    }
                }
            }
        } detail: {
            transcript
                .navigationTitle(model.thread == .supervisor ? "Supervisor" : "Agent")
                .toolbar {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Show agent", systemImage: "visionpro") { model.requestPresence() }
                            .help("Place your agent in the room")
                    }
                }
        }
        .ornament(attachmentAnchor: .scene(.bottom), contentAlignment: .top) { composer.padding(.top, 16) }
        .task(id: model.thread) { await model.reload() }
        .confirmationDialog("Disconnect from \(model.serverName)?", isPresented: $confirmsUnpair) {
            Button("Disconnect", role: .destructive) { Task { await model.unpair() } }
        } message: {
            Text("Your history stays on your server. You'll need a new pairing code to reconnect.")
        }
    }

    private func row(_ thread: ConversationThread, _ title: String, _ symbol: String) -> some View {
        Button { model.thread = thread } label: {
            Label { Text(title) } icon: { Image(systemName: symbol).foregroundStyle(AgentPalette.green) }
        }
            .listRowBackground(model.thread == thread ? RoundedRectangle(cornerRadius: 16).fill(.white.opacity(0.18)) : nil)
            .accessibilityAddTraits(model.thread == thread ? .isSelected : [])
    }

    private var transcript: some View {
        let messages = model.messages[model.thread] ?? []
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: 20) {
                ForEach(messages) { message in
                    MessageRow(text: message.text, mine: message.role == .user, source: message.sourceName)
                }
                if let sending = model.sending, sending.thread == model.thread {
                    if !messages.contains(where: { $0.requestId == sending.requestID && $0.role == .user }) {
                        MessageRow(text: sending.text, mine: true, source: nil)
                    }
                    if model.liveReply.isEmpty {
                        Label(model.activity ?? "Thinking", systemImage: "ellipsis").foregroundStyle(.secondary)
                    } else {
                        MessageRow(text: model.liveReply, mine: false, source: nil)
                    }
                }
            }
            .padding(.horizontal, 32)
            .padding(.vertical, 24)
        }
        .defaultScrollAnchor(.bottom)
        .overlay {
            if messages.isEmpty && model.sending == nil {
                if model.isLoadingHistory {
                    ProgressView()
                } else if let error = model.historyError {
                    ContentUnavailableView {
                        Label("Can't reach OpenAGI", systemImage: "wifi.exclamationmark")
                    } description: { Text(error) } actions: {
                        Button("Try again") { Task { await model.reload() } }
                    }
                } else {
                    ContentUnavailableView("No messages yet", systemImage: "sparkles",
                                           description: Text("Ask your agent anything, or tap it in your room and talk."))
                }
            }
        }
        .safeAreaInset(edge: .bottom) { notice }
    }

    @ViewBuilder private var notice: some View {
        let text = model.note ?? (messagesShown ? model.historyError : nil) ?? model.dictation.error
        if let text {
            HStack(spacing: 16) {
                Text(text).font(.callout)
                Spacer()
                if model.unsent != nil {
                    Button("Discard") { model.discardUnsent() }
                    Button("Try again") { Task { await model.retryUnsent() } }
                }
            }
            .padding(20)
            .background(.regularMaterial, in: .rect(cornerRadius: 24))
            .padding(.horizontal, 24)
        }
    }

    private var messagesShown: Bool { !(model.messages[model.thread] ?? []).isEmpty }

    private var composer: some View {
        HStack(spacing: 12) {
            Button(model.dictation.isListening ? "Stop dictation" : "Dictate",
                   systemImage: model.dictation.isListening ? "stop.fill" : "mic.fill") {
                Task { await dictate() }
            }
            .labelStyle(.iconOnly)
            TextField("Message \(model.thread == .supervisor ? "Supervisor" : "Agent")", text: $draft, axis: .vertical)
                .lineLimit(1...4)
                .frame(width: 520)
            Button("Send", systemImage: "arrow.up") {
                let text = draft
                draft = ""
                model.dictation.stop()
                Task { await model.send(text, thread: model.thread) }
            }
            .labelStyle(.iconOnly)
            .disabled(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || model.sending != nil)
        }
        .padding(16)
        .glassBackgroundEffect(in: .capsule)
    }

    private func dictate() async {
        if model.dictation.isListening { model.dictation.finish(); return }
        await model.dictation.start(draft: draft, currentDraft: { draft }) { draft = $0 }
    }
}

struct MessageRow: View {
    let text: String
    let mine: Bool
    let source: String?

    var body: some View {
        VStack(alignment: mine ? .trailing : .leading, spacing: 6) {
            Text(Self.markdown(text))
                .textSelection(.enabled)
                .padding(.horizontal, mine ? 20 : 0)
                .padding(.vertical, mine ? 14 : 0)
                .background { if mine { RoundedRectangle(cornerRadius: 24).fill(.thickMaterial) } }
            if mine, let source { Text(source).font(.caption).foregroundStyle(.secondary) }
        }
        .frame(maxWidth: 640, alignment: mine ? .trailing : .leading)
        .frame(maxWidth: .infinity, alignment: mine ? .trailing : .leading)
    }

    static func markdown(_ text: String) -> AttributedString {
        (try? AttributedString(markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)))
            ?? AttributedString(text)
    }
}
