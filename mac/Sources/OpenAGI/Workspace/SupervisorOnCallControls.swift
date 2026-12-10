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
            call.startHandsFreeReply(for: call.target, gesture: "mic")
          } label: {
            Label("Start On Call", systemImage: "waveform")
          }
          .help("Start a live Hands-Free voice call with Supervisor.")
        }
      }
      .controlSize(.small)
      if call.enabled, let question = call.target {
        HStack {
          Text("Voice reply to: \(question.title)").lineLimit(1)
          Button("Clear") { call.clearTarget() }.controlSize(.small)
        }
        .font(.caption)
      }
      if let err = voice.error, !err.isEmpty {
        Label(err, systemImage: "exclamationmark.triangle.fill")
          .font(.caption.weight(.medium))
          .foregroundStyle(WorkspaceTheme.alert)
          .textSelection(.enabled)
      } else if call.enabled {
        if let note = call.interruption ?? voice.notice {
          Text(note).font(.caption).foregroundStyle(.secondary).textSelection(.enabled)
        } else {
          Text(HotkeyManager.shared.voiceShortcutHelp)
            .font(.caption)
            .foregroundStyle(.secondary)
        }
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
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(.horizontal, 10)
    .onDisappear { call.cancelManualHold() }
  }
}

/// Active-only On Call strip shown above the Supervisor composer dock only while
/// an On Call session or live voice turn is active (keeps the chat canvas clean
/// when idle — call entry now lives directly in the composer bar).
struct SupervisorActiveOnCallTray: View {
  @ObservedObject private var call = SupervisorOnCall.shared
  @ObservedObject private var voice = SupervisorOnCall.shared.voice
  @ObservedObject private var appearance = WorkspaceAppearanceStore.shared

  var body: some View {
    if Self.shouldShowTray(enabled: call.enabled, voiceActive: voice.active, hasError: voice.error != nil) {
      SupervisorOnCallControls()
        .padding(.vertical, 6)
        .background(appearance.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: 12, style: .continuous)
            .strokeBorder((voice.error != nil ? WorkspaceTheme.alert : appearance.accent).opacity(0.35), lineWidth: 0.75)
        )
    }
  }

  static func shouldShowTray(enabled: Bool, voiceActive: Bool, hasError: Bool = false) -> Bool {
    enabled || voiceActive || hasError
  }
}

/// Compact composer-bar phone icon that starts/ends Supervisor On Call directly
/// from the chat input pill. Observes `SupervisorOnCall.shared` locally so voice
/// state ticks never trigger full-window re-renders.
struct SupervisorOnCallComposerButton: View {
  @ObservedObject private var call = SupervisorOnCall.shared
  @ObservedObject private var appearance = WorkspaceAppearanceStore.shared
  var onBeforeStart: () -> Void = {}

  var body: some View {
    let active = call.enabled
    Button {
      if active {
        call.end()
      } else {
        onBeforeStart()
        VoiceSession.shared.stop(sendControl: false)
        call.start()
        call.startHandsFreeReply(for: call.target, gesture: "mic")
      }
    } label: {
      Image(systemName: active ? "phone.fill" : "phone")
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(active ? appearance.accentForeground : appearance.inkSecondary)
        .frame(width: 30, height: 30)
        .background(
          active ? appearance.accent : appearance.surfaceActive.opacity(0.55),
          in: Circle()
        )
        .contentShape(Circle())
    }
    .buttonStyle(.plain)
    .help(Self.helpText(enabled: active, status: call.status))
    .accessibilityLabel(active ? "End On Call" : "Start On Call")
  }

  static func helpText(enabled: Bool, status: String) -> String {
    if enabled {
      return "On Call (\(status)) — click to end voice call"
    }
    return "Start On Call voice session with Supervisor"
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
