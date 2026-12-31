import SupervisorChannelsKit
import SwiftUI

/// The agent in the room. It speaks up through the glass bubble above it and
/// listens when tapped.
struct PresenceVolume: View {
    @Environment(VisionModel.self) private var model
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        AgentMarkView(mood: model.mood, lift: 0.03) { talk() }
            .ornament(attachmentAnchor: .scene(.top), contentAlignment: .bottom) { bubble }
            .ornament(attachmentAnchor: .scene(.bottom), contentAlignment: .bottom) { controls }
            .onAppear { model.presenceVisible = true }
            .onDisappear { model.presenceVisible = false; model.cancelSpoken() }
            .task { await model.start() }
            #if DEBUG
            .task { if VisionDemo.requested == .talk { talk() } }
            #endif
    }

    private var controls: some View {
        HStack(spacing: 12) {
            Button(model.dictation.isListening ? "Stop" : "Talk",
                   systemImage: model.dictation.isListening ? "stop.fill" : "mic.fill") { talk() }
                .disabled(model.sending != nil || !model.isPaired)
            Button("Open chat", systemImage: "bubble.left.and.text.bubble.right") { openWindow(id: VisionScene.main) }
                .labelStyle(.iconOnly)
        }
        .padding(12)
        .glassBackgroundEffect(in: .capsule)
    }

    @ViewBuilder private var bubble: some View {
        if hasBubble {
            VStack(alignment: .leading, spacing: 16) { bubbleContent }
                .padding(24)
                .frame(width: 380, alignment: .leading)
                .glassBackgroundEffect(in: .rect(cornerRadius: 32))
                .transition(.scale(scale: 0.8, anchor: .bottom).combined(with: .opacity))
        }
    }

    private var hasBubble: Bool {
        !model.isPaired || model.mood == .listening || !model.spokenDraft.isEmpty || model.sending != nil || model.dictation.error != nil
            || model.note != nil || model.lastReply != nil || model.ping != nil
    }

    @ViewBuilder private var bubbleContent: some View {
        if !model.isPaired {
            // visionOS can bring this volume back before setup is finished.
            Text("Connect to OpenAGI to wake me up.").font(.title3)
            Button("Set up") { openWindow(id: VisionScene.main) }
        } else if model.mood == .listening || !model.spokenDraft.isEmpty {
            Label(model.mood == .listening ? "Listening" : "Send this?", systemImage: "waveform")
                .font(.headline)
            Text(model.spokenDraft.isEmpty ? "Go ahead, I'm listening." : model.spokenDraft)
                .font(.title3).lineLimit(6)
            HStack {
                Button("Cancel") { model.cancelSpoken() }
                Spacer()
                Button("Send") { Task { await model.sendSpoken() } }
                    .buttonStyle(.borderedProminent).tint(AgentPalette.green)
                    .disabled(model.spokenDraft.isEmpty)
            }
        } else if model.sending != nil {
            Label(model.activity ?? "Thinking", systemImage: "ellipsis").font(.headline)
            if !model.liveReply.isEmpty { Text(MessageRow.markdown(model.liveReply)).lineLimit(6) }
        } else if let text = model.dictation.error ?? model.note {
            Text(text)
            if model.unsent != nil {
                Button("Try again") { Task { await model.retryUnsent() } }
            }
        } else if let reply = model.lastReply {
            Text(MessageRow.markdown(reply)).lineLimit(8)
            Button("Done") { model.clearReply() }
        } else if let card = model.ping {
            decision(card)
        }
    }

    @ViewBuilder private func decision(_ card: SupervisorWatchCard) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(card.project ?? "Needs you").font(.callout).foregroundStyle(.secondary)
            Spacer()
            Button("Not now", systemImage: "xmark") { model.dismissPing() }
                .labelStyle(.iconOnly).buttonStyle(.borderless)
        }
        Text(card.headline).font(.title3.weight(.semibold)).fixedSize(horizontal: false, vertical: true)
        if let state = model.actionState {
            Text(state.statusText).foregroundStyle(.secondary)
        } else if let action = model.pendingAction {
            // A glance and a pinch are easy to do by accident: always confirm.
            Text("Send “\(action.label)” to \(action.target.recipient)?")
            if card.risky { Label("This is hard to undo.", systemImage: "exclamationmark.triangle") }
            HStack {
                Button("Back") { model.cancelAction() }
                Spacer()
                Button("Send") { Task { await model.confirmAction() } }
                    .buttonStyle(.borderedProminent).tint(AgentPalette.green)
            }
        } else {
            if let detail = card.detail { Text(detail).foregroundStyle(.secondary).lineLimit(4) }
            if card.hasItems {
                Text("This one has \(card.items.count) questions. Answer them on your iPhone or Mac.").font(.callout)
            } else {
                ForEach(card.choices) { choice in
                    Button(role: choice.destructive ? .destructive : nil) { model.choose(choice) } label: {
                        HStack {
                            Text(choice.label)
                            Spacer()
                            if choice.recommended { Text("Suggested").font(.caption).foregroundStyle(.secondary) }
                        }
                    }
                }
            }
        }
    }

    private func talk() {
        guard model.isPaired, model.sending == nil else { return }
        Task { await model.toggleTalk() }
    }
}
