import AppKit
import Carbon.HIToolbox
import SupervisorChannelsKit
import SwiftUI

enum SettingsTab: String, CaseIterable, Identifiable {
  case general
  case models
  case connections
  case notifications
  case privacy
  case advanced

  var id: String { rawValue }

  var title: String {
    switch self {
    case .general: return "General"
    case .models: return "Models & Budget"
    case .connections: return "Connections"
    case .notifications: return "Notifications"
    case .privacy: return "Privacy & Capture"
    case .advanced: return "Advanced"
    }
  }

  var systemImage: String {
    switch self {
    case .general: return "gearshape"
    case .models: return "cpu"
    case .connections: return "network"
    case .notifications: return "bell.badge"
    case .privacy: return "hand.raised"
    case .advanced: return "wrench.and.screwdriver"
    }
  }
}

@MainActor
final class SettingsWindowController: ObservableObject {
  static let shared = SettingsWindowController()
  @Published var selectedTab: SettingsTab = .general
  private var window: NSWindow?

  func show(tab: SettingsTab = .general) {
    selectedTab = tab
    if let win = window {
      win.makeKeyAndOrderFront(nil)
      NSApp.activate(ignoringOtherApps: true)
      return
    }
    let root = UnifiedSettingsView(controller: self)
      .frame(minWidth: 680, minHeight: 500)
    let host = NSHostingController(rootView: root)
    let win = NSWindow(contentViewController: host)
    win.title = "OpenAGI Settings"
    win.styleMask = [.titled, .closable, .miniaturizable, .resizable]
    win.setContentSize(NSSize(width: 740, height: 560))
    win.center()
    win.isReleasedWhenClosed = false
    self.window = win
    win.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
  }
}

private struct UnifiedSettingsView: View {
  @ObservedObject var controller: SettingsWindowController

  var body: some View {
    TabView(selection: $controller.selectedTab) {
      GeneralSettingsTab()
        .tabItem { Label(SettingsTab.general.title, systemImage: SettingsTab.general.systemImage) }
        .tag(SettingsTab.general)

      ModelsBudgetSettingsTab()
        .tabItem { Label(SettingsTab.models.title, systemImage: SettingsTab.models.systemImage) }
        .tag(SettingsTab.models)

      ConnectionsSettingsTab()
        .tabItem { Label(SettingsTab.connections.title, systemImage: SettingsTab.connections.systemImage) }
        .tag(SettingsTab.connections)

      NotificationsVoiceSettingsTab()
        .tabItem { Label(SettingsTab.notifications.title, systemImage: SettingsTab.notifications.systemImage) }
        .tag(SettingsTab.notifications)

      PrivacyPanel()
        .tabItem { Label(SettingsTab.privacy.title, systemImage: SettingsTab.privacy.systemImage) }
        .tag(SettingsTab.privacy)

      AdvancedSettingsTab()
        .tabItem { Label(SettingsTab.advanced.title, systemImage: SettingsTab.advanced.systemImage) }
        .tag(SettingsTab.advanced)
    }
    .padding(8)
  }
}

private struct GeneralSettingsTab: View {
  @ObservedObject private var state = AppState.shared
  @ObservedObject private var updates = UpdateController.shared
  @AppStorage(BusySendBehavior.defaultsKey) private var busySendBehavior = BusySendBehavior.default.rawValue
  @AppStorage(OverlayController.enabledKey) private var quickAskEnabled = true

  var body: some View {
    Form {
      Section("Desktop App") {
        Toggle("Show in Dock", isOn: Binding(
          get: { state.showsInDock },
          set: { state.setShowsInDock($0) }
        ))
        Toggle("Open at Login", isOn: Binding(
          get: { state.loginItemEnabled },
          set: { state.setLoginItemEnabled($0) }
        ))
        Toggle("Enable Quick Ask (⌥Space)", isOn: Binding(
          get: { quickAskEnabled },
          set: { newValue in
            quickAskEnabled = newValue
            OverlayController.setEnabled(newValue)
          }
        ))
        Picker("While Supervisor replies", selection: $busySendBehavior) {
          ForEach(BusySendBehavior.allCases) { behavior in
            Text(behavior.title).tag(behavior.rawValue)
          }
        }
      }

      Section("Appearance") {
        WorkspaceAppearanceSwitcherView()
      }

      Section("Updates") {
        if updates.isEnabled {
          if let version = updates.availableVersion {
            Label("Update available: v\(version)", systemImage: "arrow.down.circle.fill")
              .foregroundStyle(.blue)
          }
          if let warning = updates.installLocationWarning {
            Text(warning).font(.caption).foregroundStyle(.orange)
          }
          Toggle("Check automatically", isOn: Binding(
            get: { updates.automaticallyChecksForUpdates },
            set: { updates.setAutomaticallyChecksForUpdates($0) }
          ))
          Toggle("Install and restart automatically", isOn: Binding(
            get: { updates.automaticallyInstallsAndRestarts },
            set: { updates.setAutomaticallyInstallsAndRestarts($0) }
          ))
          .disabled(!updates.allowsAutomaticInstall)
          HStack {
            Button("Check for Updates…") { updates.checkForUpdates() }
            if let hubVer = updates.hubUpdateAvailable {
              Spacer()
              Button("Update Hub (v\(hubVer))") {
                Task { await updates.triggerHubUpdate() }
              }
            }
          }
        } else {
          Text("Auto-updates are unavailable in unsigned or local source builds.")
            .font(.caption)
            .foregroundStyle(.secondary)
          Button("About Auto-Updates…") { updates.checkForUpdates() }
        }
      }
    }
    .formStyle(.grouped)
    .task { await updates.refreshHubUpdateStatus() }
  }
}

private struct ModelsBudgetSettingsTab: View {
  @ObservedObject private var state = AppState.shared

  var body: some View {
    Form {
      Section("Model Provider") {
        switch state.providerSetupStatus {
        case .configured:
          LabeledContent("Active provider", value: state.providerName)
        case .needsSetup:
          Label("No model provider is configured yet.", systemImage: "exclamationmark.triangle.fill")
            .foregroundStyle(.orange)
          HStack {
            Button("Configure in Server Admin (Web) ↗") {
              state.openDashboard(path: "/setup")
            }
          }
        case .unknown:
          Text("Waiting for the local daemon to report model configuration.")
            .foregroundStyle(.secondary)
        }
      }

      Section("Daily Budget") {
        LabeledContent("Spent today", value: String(format: "$%.2f / $%.2f", state.spentToday, state.spentLimit))
        ProgressView(value: state.spentLimit > 0 ? min(1.0, state.spentToday / state.spentLimit) : 0)
        Button("Adjust model & budget in Server Admin (Web) ↗") {
          state.openDashboard(path: "/setup?advanced=1")
        }
      }

      Section("Memory") {
        LabeledContent("Short-term", value: "\(state.memoryShort)")
        LabeledContent("Medium-term", value: "\(state.memoryMedium)")
        LabeledContent("Long-term", value: "\(state.memoryLong)")
      }
    }
    .formStyle(.grouped)
  }
}

private struct ConnectionsSettingsTab: View {
  @ObservedObject private var state = AppState.shared
  @State private var remoteCaptureURL = ""
  @State private var remoteCaptureToken = ""
  @State private var remoteOutreachURL = ""
  @State private var remoteOutreachToken = ""
  @State private var savedNote: String?

  var body: some View {
    Form {
      Section("Local Daemon") {
        LabeledContent("Endpoint", value: state.baseURL.absoluteString)
        LabeledContent("Status", value: statusDescription)
        HStack {
          Button(state.paused ? "Resume Agent" : "Pause Agent") {
            Task { await state.togglePause() }
          }
          Button("Restart Daemon") {
            _ = DaemonController.shared.restart(force: true)
          }
          Button("Copy Auth Token") {
            guard let token = state.authToken(), !token.isEmpty else { return }
            let pb = NSPasteboard.general
            pb.clearContents()
            pb.setString(token, forType: .string)
            savedNote = "Auth token copied."
          }
        }
      }

      Section("Paired Devices") {
        Button("Connect a Phone…") {
          PhonePairingWindowController.shared.show(state: state)
        }
      }

      Section("Remote Hub Overrides") {
        TextField("Remote capture hub URL (optional)", text: $remoteCaptureURL)
        SecureField("Remote capture token", text: $remoteCaptureToken)
        TextField("Remote outreach hub URL (optional)", text: $remoteOutreachURL)
        SecureField("Remote outreach token", text: $remoteOutreachToken)
        HStack {
          Button("Save Remote Settings") {
            state.setCaptureMain(
              url: remoteCaptureURL.trimmingCharacters(in: .whitespacesAndNewlines),
              token: remoteCaptureToken.trimmingCharacters(in: .whitespacesAndNewlines)
            )
            state.setOutreachMain(
              url: remoteOutreachURL.trimmingCharacters(in: .whitespacesAndNewlines),
              token: remoteOutreachToken.trimmingCharacters(in: .whitespacesAndNewlines)
            )
            savedNote = "Saved remote hub settings."
          }
          if let savedNote {
            Text(savedNote).font(.caption).foregroundStyle(.secondary)
          }
        }
      }
    }
    .formStyle(.grouped)
    .onAppear {
      remoteCaptureURL = state.captureRemoteURL
      remoteCaptureToken = state.captureRemoteToken
      remoteOutreachURL = state.outreachRemoteURL
      remoteOutreachToken = state.outreachToken
    }
  }

  private var statusDescription: String {
    if state.daemonManagedExternally { return "External daemon" }
    switch state.status {
    case .healthy: return "Online"
    case .degraded: return "Needs attention"
    case .down: return state.reachability == .notResponding ? "Not responding" : "Offline"
    case .unknown: return "Connecting…"
    }
  }
}

private struct NotificationsVoiceSettingsTab: View {
  @AppStorage(DesktopSmartNotifier.enabledDefaultsKey) private var smartNotificationsEnabled = true
  @ObservedObject private var onCall = SupervisorOnCall.shared
  @State private var voiceKeyCode: String = ""

  var body: some View {
    Form {
      Section("Desktop Notifications") {
        Toggle("Smart supervisor notifications", isOn: $smartNotificationsEnabled)
        Button("Open macOS Notification Settings…") {
          if let url = URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension") {
            NSWorkspace.shared.open(url)
          }
        }
      }

      Section("Voice & On Call") {
        LabeledContent("Voice shortcut", value: HotkeyManager.shared.voiceShortcutHelp)
        HStack {
          TextField("Carbon keyCode (default 49 = Space)", text: $voiceKeyCode)
          Button("Apply") {
            if let code = UInt32(voiceKeyCode.trimmingCharacters(in: .whitespaces)) {
              let existingMods = UserDefaults.standard.object(forKey: HotkeyManager.voiceModifiersKey) == nil
                ? UInt32(optionKey | shiftKey)
                : UInt32(clamping: UserDefaults.standard.integer(forKey: HotkeyManager.voiceModifiersKey))
              HotkeyManager.shared.configureVoice(keyCode: code, modifiers: existingMods)
            }
          }
        }
        LabeledContent("Supervisor On Call", value: onCall.enabled ? onCall.status : "Off")
        if onCall.enabled {
          HStack {
            Button(onCall.muted ? "Unmute" : "Mute") { onCall.toggleMute() }
            Button("End On Call") { onCall.end() }
          }
        }
      }
    }
    .formStyle(.grouped)
    .onAppear {
      let current = UserDefaults.standard.object(forKey: HotkeyManager.voiceKeyCodeKey) == nil
        ? Int(kVK_Space)
        : UserDefaults.standard.integer(forKey: HotkeyManager.voiceKeyCodeKey)
      voiceKeyCode = "\(current)"
    }
  }
}

private struct AdvancedSettingsTab: View {
  @ObservedObject private var state = AppState.shared
  @ObservedObject private var updates = UpdateController.shared

  var body: some View {
    Form {
      Section("Diagnostics") {
        if let err = state.lastError {
          Text(err).foregroundStyle(.red).font(.caption)
        }
        if state.findings.isEmpty {
          Label("No health findings reported", systemImage: "checkmark.circle.fill")
            .foregroundStyle(.green)
        } else {
          ForEach(state.findings) { finding in
            Label("\(finding.area): \(finding.note)", systemImage: "exclamationmark.triangle")
              .font(.caption)
          }
        }
        HStack {
          Button("Show Daemon Log…") {
            let path = AppState.dataDir().appendingPathComponent("daemon.log")
            NSWorkspace.shared.open(
              [path],
              withApplicationAt: URL(fileURLWithPath: "/System/Applications/Utilities/Console.app"),
              configuration: NSWorkspace.OpenConfiguration()
            ) { _, error in
              if error != nil { NSWorkspace.shared.activateFileViewerSelecting([path]) }
            }
          }
          Button("Check Hub Server Update") {
            Task { await updates.refreshHubUpdateStatus() }
          }
        }
        if let hubVer = updates.hubUpdateAvailable {
          HStack {
            Text("Hub server update available: v\(hubVer)")
              .font(.caption)
              .foregroundStyle(.blue)
            Spacer()
            Button("Apply Hub Update") {
              Task { await updates.triggerHubUpdate() }
            }
          }
        }
      }

      Section("Server Admin (Web)") {
        Text("The web interface is intended for headless servers, raw MCP/OAuth setup, and advanced diagnostics. Use the OpenAGI desktop app for daily chat, projects, and search.")
          .font(.caption)
          .foregroundStyle(.secondary)
        Button("Open Server Admin (Web) ↗") {
          state.openDashboard(path: "/setup?advanced=1")
        }
      }
    }
    .formStyle(.grouped)
  }
}
