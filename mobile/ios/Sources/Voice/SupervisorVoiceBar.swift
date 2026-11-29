import SwiftUI

// Voice Mode's status line in the Supervisor chat. Start and Stop are one
// composer icon (ChatView's `voiceButton`), so this never adds a full-width
// button: while voice runs it says what is happening and to whom
// ("Listening · Supervisor"); afterwards it shows the last note ("Voice
// ended…", a setup or error message) until dismissed or voice starts again.
struct SupervisorVoiceBar: View {
    let status: VoiceStatus
    let note: String?
    let onDismiss: () -> Void

    nonisolated static func stateLabel(_ status: VoiceStatus) -> String? {
        switch status.phase {
        case .idle: return nil
        case .connecting: return "Connecting…"
        case .ready:
            if status.speaking { return "Speaking" }
            if status.recording { return "Listening" }
            return "Voice on"
        }
    }

    /// The idle note only shows until dismissed; while voice runs, the
    /// session's own message (a readback, a tool step) shows with the state.
    nonisolated static func shows(status: VoiceStatus, note: String?) -> Bool {
        status.isActive || status.message != nil || note != nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            if let label = Self.stateLabel(status) {
                HStack(spacing: 6) {
                    Image(systemName: status.speaking ? "speaker.wave.2.fill" : (status.recording ? "mic.fill" : "waveform"))
                        .font(.footnote)
                        .foregroundStyle(status.recording && !status.speaking ? Theme.alert : Theme.live)
                        .accessibilityHidden(true)
                    Text("\(label) · Supervisor")
                        .font(.footnote.weight(.semibold))
                        .accessibilityIdentifier("supervisor-voice-state")
                }
                .accessibilityElement(children: .combine)
                .accessibilityLabel("Voice with Supervisor: \(label)")
            }
            if let message = status.message ?? note {
                HStack(alignment: .center, spacing: 4) {
                    Text(message)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .lineLimit(3)
                        .accessibilityIdentifier("supervisor-voice-message")
                    Spacer(minLength: 0)
                    if !status.isActive {
                        Button(action: onDismiss) {
                            Image(systemName: "xmark")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(Theme.muted)
                                .frame(width: 44, height: 44)
                                .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Dismiss voice note")
                        .accessibilityIdentifier("supervisor-voice-dismiss")
                    }
                }
            }
        }
        .padding(.horizontal, 16)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
