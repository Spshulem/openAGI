import SwiftUI

struct SupervisorOnCallControls: View {
  @ObservedObject private var call = SupervisorOnCall.shared
  @ObservedObject private var voice = SupervisorOnCall.shared.voice

  var body: some View {
    VStack(alignment: .leading, spacing: 5) {
      HStack(spacing: 8) {
        if call.enabled {
          Label("On Call · \(call.status)", systemImage: call.statusIcon)
            .font(.caption.weight(.medium))
            .foregroundStyle(call.status == "Listening" ? Color.accentColor : .primary)
          Button(call.muted ? "Unmute" : "Mute") { call.toggleMute() }
          Button(call.manuallyHolding ? "Send voice" : "Talk") {
            if call.manuallyHolding { call.release(.mic) } else { call.press(.mic) }
          }
          .disabled(call.muted || call.speakingAlert || (voice.isHeld && !call.manuallyHolding))
          .help("Start talking, then click Send voice. The global shortcut records only while held.")
          Menu("Needs You: \(call.alertMode.rawValue)") {
            ForEach(OnCallAlertMode.allCases, id: \.self) { mode in
              Button(mode.rawValue) { call.setAlertMode(mode) }
            }
            if call.alertMode == .speak {
              Divider()
              Button("Allow Focus status for spoken alerts…") { call.requestFocusSharing() }
            }
          }
          .help("Ping or speak for new decisions. Speak uses a system ping if Focus status is unavailable.")
          Spacer(minLength: 0)
          Button("End On Call") { call.end() }
        } else {
          Button {
            VoiceSession.shared.stop(sendControl: false)
            call.start()
          } label: {
            Label("Start On Call", systemImage: "waveform")
          }
          .help("Keep Supervisor voice available while OpenAGI runs. The microphone stays off until you talk.")
        }
      }
      .controlSize(.small)
      if call.enabled {
        if let question = call.target {
          HStack {
            Text("Voice reply to: \(question.title)").lineLimit(1)
            Button("Clear") { call.clearTarget() }.controlSize(.small)
          }
          .font(.caption)
        }
        if let note = call.interruption ?? voice.error ?? voice.notice {
          Text(note).font(.caption).foregroundStyle(.secondary).textSelection(.enabled)
        } else {
          Text(HotkeyManager.shared.voiceShortcutHelp)
            .font(.caption)
            .foregroundStyle(.secondary)
        }
        if voice.hubVoiceDisabled {
          Button {
            Task {
              if await voice.enableVoiceOnHub() {
                call.clearInterruption()
              }
            }
          } label: {
            Label(voice.enablingHubVoice ? "Enabling Voice on Hub…" : "Enable Voice on Hub", systemImage: "waveform")
          }
          .buttonStyle(.borderedProminent)
          .controlSize(.small)
          .disabled(voice.enablingHubVoice)
          .help("Turns Hub Voice on for this hub and all paired Macs, phones, and glasses without restarting.")
        }
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(.horizontal, 10)
    .onDisappear { call.cancelManualHold() }
  }
}

extension SupervisorOnCall {
  var statusIcon: String {
    switch status {
    case "Listening": "mic.fill"
    case "Speaking": "speaker.wave.2.fill"
    case "Muted": "mic.slash.fill"
    case "Reconnecting": "arrow.clockwise"
    case "Thinking": "ellipsis"
    default: "waveform"
    }
  }
}
