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
            .foregroundStyle(call.status == "Listening" || call.status == "Hands-Free" ? Color.accentColor : .primary)
          Button(call.muted ? "Unmute" : "Mute") { call.toggleMute() }
          Button(call.manuallyHolding ? "Send voice" : "Talk") {
            if call.manuallyHolding { call.release(.mic) } else { call.press(.mic) }
          }
          .disabled(call.muted || call.speakingAlert || voice.handsFree || (voice.isHeld && !call.manuallyHolding))
          .help("Start talking, then click Send voice. The global shortcut records only while held.")
          Button(voice.handsFree && voice.active ? "Stop Hands-Free" : "Hands-Free (30s)") {
            call.toggleHandsFree()
          }
          .disabled(call.muted || call.speakingAlert || call.manuallyHolding || voice.isHeld)
          .help("Continuous back-and-forth voice conversation. Returns automatically to zero-token standby after 30s of quiet.")
          Menu("Needs You: \(call.alertMode.rawValue)") {
            ForEach(OnCallAlertMode.allCases, id: \.self) { mode in
              Button(mode.rawValue) { call.setAlertMode(mode) }
            }
            if call.alertMode == .speak {
              Divider()
              Button("Allow Focus status for spoken alerts…") { call.requestFocusSharing() }
            }
          }
          .help("Ping or speak for new decisions. Speak pauses automatically while you're on another call.")
          Menu("All-Day") {
            Button {
              call.setStayOnAllDay(!call.stayOnAllDay)
            } label: {
              if call.stayOnAllDay {
                Label("Stay On Call all day (auto-resume after calls & unlock)", systemImage: "checkmark")
              } else {
                Text("Stay On Call all day (auto-resume after calls & unlock)")
              }
            }
            Button {
              call.setAutoListenAfterAlert(!call.autoListenAfterAlert)
            } label: {
              if call.autoListenAfterAlert {
                Label("Listen 30s hands-free after spoken alerts", systemImage: "checkmark")
              } else {
                Text("Listen 30s hands-free after spoken alerts")
              }
            }
            Divider()
            Button {
              call.setWakeWordEnabled(!call.wakeWordEnabled)
            } label: {
              if call.wakeWordEnabled {
                Label("Local Wake Word (free, on-device)", systemImage: "checkmark")
              } else {
                Text("Local Wake Word (free, on-device)")
              }
            }
            Menu("Wake Keywords (\(call.wakeKeywords))") {
              ForEach([
                ("open agi, openagi, hey supervisor, supervisor", "OpenAGI & Supervisor (Default)"),
                ("hey supervisor, supervisor", "Supervisor only"),
                ("open agi, openagi", "OpenAGI only")
              ], id: \.0) { preset, label in
                Button {
                  call.setWakeKeywords(preset)
                } label: {
                  if call.wakeKeywords == preset {
                    Label(label, systemImage: "checkmark")
                  } else {
                    Text(label)
                  }
                }
              }
            }
          }
          .help("Keep On Call armed all day without interrupting calls, auto-listen 30s after alerts, or use free local wake words.")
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
        if let note = voice.error ?? call.interruption ?? voice.notice {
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
    case "Listening", "Hands-Free": "mic.fill"
    case "Speaking": "speaker.wave.2.fill"
    case "Muted": "mic.slash.fill"
    case "Busy (on a call)": "phone.fill"
    case "Wake Word": "ear"
    case "Reconnecting": "arrow.clockwise"
    case "Thinking": "ellipsis"
    default: "waveform"
    }
  }
}
