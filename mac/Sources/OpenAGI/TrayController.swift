import SupervisorChannelsKit
import SwiftUI

struct TrayLabel: View {
  @ObservedObject var state: AppState
  @ObservedObject private var onCall = SupervisorOnCall.shared
  @ObservedObject private var updates = UpdateController.shared

  var body: some View {
    HStack(spacing: 2) {
      // Vector, drawn at the menu bar's backing scale; a template image, so
      // macOS tints it for light/dark menu bars like an SF Symbol.
      Image(nsImage: TrayLabel.menuIcon)
      if updates.availableVersion != nil {
        Image(systemName: "arrow.down.circle.fill").renderingMode(.template)
          .accessibilityLabel("Update available")
      }
      if onCall.enabled {
        Image(systemName: onCall.statusIcon)
          .accessibilityLabel("Supervisor On Call: \(onCall.status)")
      }
      // Tiny status dot to the right when something needs attention.
      switch state.status {
      case .healthy, .unknown:
        EmptyView()
      case .degraded:
        Image(systemName: "exclamationmark.triangle.fill").renderingMode(.template)
      case .down:
        Image(systemName: "xmark.octagon.fill").renderingMode(.template)
      }
    }
  }

  private static let menuIcon = MenuBarIcon.makeImage()
}

struct TrayMenu: View {
  @ObservedObject var state: AppState
  @ObservedObject private var onCall = SupervisorOnCall.shared
  @AppStorage(BusySendBehavior.defaultsKey) private var busySendBehavior = BusySendBehavior.default.rawValue
  @AppStorage(OverlayController.enabledKey) private var quickAskEnabled = true
  // Observe CaptureSettings.shared so the Capture submenu re-renders when
  // `enabled` or `pausedUntil` flips — otherwise after Disable the label
  // stays "Disable capture" until the menu is reopened.
  @ObservedObject var captureSettings: CaptureSettings = CaptureSettings.shared
  // Observe permission state so the Capture submenu can say why capture is off.
  // The app is an accessory (no Dock icon, no main window) — the tray is the
  // only always-reachable surface, so a missing permission has to show here or
  // the user just sees capture silently doing nothing.
  @ObservedObject var capturePermissions: CapturePermissions = CapturePermissions.shared
  // Observe the outreach consumer so the pending-count line stays live.
  @ObservedObject var outreach: OutreachConsumer = OutreachConsumer.shared
  @ObservedObject var approvals = PendingApprovalConsumer.shared
  @ObservedObject var brief = BriefConsumer.shared
  @ObservedObject var fleet = FleetConsumer.shared
  // Sparkle owns the persisted preferences; observing the wrapper keeps these
  // toggles in sync after the user changes one from the tray.
  @ObservedObject var updates: UpdateController = UpdateController.shared

  var body: some View {
    Group {
      headerSection
      if onCall.enabled {
        Divider()
        Text("Supervisor On Call · \(onCall.status)")
        Button(onCall.muted ? "Unmute Supervisor" : "Mute Supervisor") { onCall.toggleMute() }
        Button("End On Call") { onCall.end() }
        Button("Open Supervisor Chat…") { SupervisorWindowController.shared.show(channel: .general) }
      }
      Divider()
      outreachSection
      tasksSection
      Divider()
      sessionsSection
      Divider()
      actionsSection
      Divider()
      footerSection
    }
  }

  // Top user tasks, today + this_week pending. "+ Add task" drops the user
  // into chat with a draft message so they can describe the task in natural
  // language and the agent's add_task tool routes it. Top-task entries +
  // "View all" still go to the Tasks tab for the structured view.
  @ViewBuilder private var tasksSection: some View {
    if state.tasksUnavailable {
      Button("Tasks unavailable — open Tasks…") { SupervisorWindowController.shared.show(channel: .tasks) }
    } else if !state.tasksLoaded {
      Text("Loading tasks…").disabled(true).font(.caption)
    } else if state.topTasks.isEmpty {
      Text("No pending tasks").disabled(true).font(.caption)
    } else {
      Text("Top tasks").disabled(true).font(.caption)
      ForEach(state.topTasks) { t in
        Button(taskLabel(t)) { SupervisorWindowController.shared.show(channel: .tasks) }
      }
      Button("View all tasks…") { SupervisorWindowController.shared.show(channel: .tasks) }
    }
    Button("+ Add task…") { SupervisorWindowController.shared.show(channel: .tasks) }
  }

  // Proactive-outreach items needing the user. Count acts as the tray "badge";
  // opening it summons the Quick Ask overlay where the full list + buttons live.
  @ViewBuilder private var outreachSection: some View {
    let count = AttentionBadge.count(
      briefKeys: brief.items.map { item in
        item.entityRef.map { "\($0.kind):\($0.id)" } ?? "brief:\(item.id)"
      }, outreach: outreach.items, approvalIDs: approvals.items.map(\.id),
      fleetIDs: fleet.available ? fleet.questions.map(\.id) : [])
    if count > 0 {
      Button("● \(count) need\(count == 1 ? "s" : "") you…") {
        if OverlayController.isEnabled {
          // Supervisor when every item is a question that tab lists instead.
          OverlayState.shared.selectTab(!approvals.items.isEmpty || !brief.items.isEmpty ? .tasks : fleet.tab(showing: outreach.items))
          OverlayController.shared.show()
          OverlayState.shared.expanded = true
        } else {
          SupervisorWindowController.shared.show()
        }
      }
      Divider()
    }
  }

  private func taskLabel(_ t: AppState.TaskSummary) -> String {
    let prefix: String = {
      switch t.bucket {
      case "today": return "● "
      case "this_week": return "○ "
      default: return "  "
      }
    }()
    let trim = t.title.count > 60 ? String(t.title.prefix(60)) + "…" : t.title
    return prefix + trim
  }

  // Status header
  private var headerSection: some View {
    Group {
      Text(statusLine).disabled(true)
      if let available = updates.availableVersion {
        Button("↑ Update Available (v\(available))…") { updates.checkForUpdates() }
      } else if let hubVer = updates.hubUpdateAvailable {
        Button("↑ Hub Update Available (v\(hubVer))…") {
          Task { await updates.triggerHubUpdate() }
        }
      }
      if let err = state.lastError {
        Text("⚠ \(err)").disabled(true).foregroundStyle(.red).lineLimit(3)
        Button("Show daemon log…") { revealDaemonLog() }
      }
      switch state.providerSetupStatus {
      case .configured:
        Text("Model: \(state.providerName)").disabled(true)
      case .needsSetup:
        Button("Configure model…") { SettingsWindowController.shared.show(tab: .models) }
      case .unknown:
        Text("Model setup cannot be checked until the daemon responds").disabled(true)
      }
      Text("Today: $\(formatUsd(state.spentToday)) / $\(formatUsd(state.spentLimit))")
        .disabled(true)
      Text("Memory · short \(state.memoryShort) · medium \(state.memoryMedium) · long \(state.memoryLong)")
        .disabled(true)
    }
  }

  private func revealDaemonLog() {
    let path = AppState.dataDir().appendingPathComponent("daemon.log")
    NSWorkspace.shared.open([path], withApplicationAt: URL(fileURLWithPath: "/System/Applications/Utilities/Console.app"), configuration: NSWorkspace.OpenConfiguration()) { _, error in
      if error != nil {
        // Fallback: reveal in Finder
        NSWorkspace.shared.activateFileViewerSelecting([path])
      }
    }
  }

  /// Say what pressing the button will actually do, in the plain imperative the
  /// rest of this menu uses ("Pause agent", "Show daemon log…").
  ///
  /// What shipped was `state.status == .down ? "↻ Restart daemon" : "↻ Restart
  /// daemon (recover)"`, and "(recover)" was wrong twice over. It named an
  /// implementation detail — that bouncing a daemon which still answers is how
  /// you clear a wedged one — so the user read it as a warning. And it was on
  /// screen nearly permanently, because the .degraded branch it lived in is
  /// mostly not about the daemon at all: computeStatus() returns .degraded once
  /// spend passes 70% of the daily cap (AppState.computeStatus), which for a
  /// daily user is most of every afternoon with a completely healthy daemon.
  /// A budget number was being rendered as a permanent "recover" button.
  private var restartLabel: String {
    if state.daemonManagedExternally {
      return "Daemon managed externally…"
    }
    switch state.reachability {
    case .notRunning:
      // Nothing holds the port. This starts a daemon; it doesn't restart one.
      return "↻ Start daemon"
    case .notResponding:
      // Alive, still owns 43210, no longer answering. An app-owned listener is
      // terminated before respawning; an external listener is preserved and
      // explained when the user presses the action.
      return "↻ Force-quit and restart daemon"
    case .serving:
      // It is answering. Restarting is ordinary maintenance, not a rescue.
      return "↻ Restart daemon"
    }
  }

  private var statusLine: String {
    // An unconfigured agent isn't "online" in any sense the user cares
    // about — say so before anything else.
    if state.providerSetupStatus == .needsSetup { return "● setup needed" }
    switch state.status {
    case .healthy: return "● online"
    case .degraded: return "● needs attention"
    // "offline" is false for a process that is running and holding the port —
    // which is exactly the case where the user most needs the truth, because
    // the fix is different. Only say offline when nothing is listening.
    case .down: return state.reachability == .notResponding ? "● daemon not responding" : "● daemon offline"
    case .unknown: return "● connecting…"
    }
  }

  private func formatUsd(_ v: Double) -> String { String(format: "%.2f", v) }

  // Recent sessions
  @ViewBuilder private var sessionsSection: some View {
    if state.recentSessions.isEmpty {
      Text("No recent sessions").disabled(true)
    } else {
      Text("Recent activity").disabled(true).font(.caption)
      ForEach(state.recentSessions) { s in
        Button(truncate(s.lastMessage, 50)) {
          SupervisorWindowController.shared.show(channel: .sessions)
        }
      }
    }
  }

  private func truncate(_ s: String, _ n: Int) -> String {
    s.count > n ? String(s.prefix(n)) + "…" : s
  }

  // Pause / dashboard / audit / settings
  private var actionsSection: some View {
    Group {
      Button(state.paused ? "Resume agent" : "Pause agent") {
        Task { await state.togglePause() }
      }
      // Always available—not only after a health failure. Updating, changing
      // settings, or clearing stale runtime state are ordinary maintenance.
      // force: the button replaces an adopted bundle-owned listener. A
      // terminal-managed listener is preserved and explained instead.
      Button(restartLabel) { restartDaemon() }
      Button("Open Supervisor Workspace…") { SupervisorWindowController.shared.show() }
      // Supervisor chat: what Send does while a reply runs (this Mac).
      Picker("While Supervisor replies", selection: $busySendBehavior) {
        ForEach(BusySendBehavior.allCases) { behavior in
          Text(behavior.title).tag(behavior.rawValue)
        }
      }
      Button("Connect a phone…") { openPhonePairing() }
      Button("Activity log…") { SupervisorWindowController.shared.show(channel: .activity) }
      Button("Health & diagnostics…") { SettingsWindowController.shared.show(tab: .advanced) }
      Button("Settings…") { SettingsWindowController.shared.show(tab: .general) }
      Button("Permissions & privacy…") { SettingsWindowController.shared.show(tab: .privacy) }
      Button("Copy auth token") { copyAuthToken() }

      Divider()
      Menu("Capture") {
        // Keep both recovery paths visible: a deliberate request retry and the
        // System Settings pane. Neither runs from a timer or status refresh.
        if captureSettings.enabled && !capturePermissions.screenRecordingGranted {
          Text("⚠ Screen Recording not granted — capture off").disabled(true).font(.caption)
          Button("Request Screen Recording permission…") {
            CapturePermissions.shared.requestScreenRecordingFromPermissionButton()
            CapturePermissions.shared.beginWatchingForGrant()
          }
          Button("Open Screen Recording settings…") {
            CapturePermissions.shared.openScreenRecordingSettings()
          }
          Divider()
        }
        Button(captureLabel()) { CaptureController.shared.toggleEnabled() }
        Button("Pause for 1 hour") { CaptureController.shared.togglePause(durationHours: 1) }
        Button("Pause until tomorrow") { CaptureController.shared.togglePause(durationHours: 12) }
        if CaptureSettings.shared.pausedUntil != nil {
          Button("Resume capture") { CaptureSettings.shared.pausedUntil = nil; CaptureController.shared.apply() }
        }
        Divider()
        Button("Privacy settings…") { PrivacyWindowController.shared.show() }
      }
    }
  }

  private func captureLabel() -> String {
    // Read through the @ObservedObject so SwiftUI knows to rebuild the
    // menu when CaptureSettings.shared.enabled changes. captureSettings
    // and CaptureSettings.shared are the same instance.
    if captureSettings.enabled {
      return "Disable capture"
    }
    return "Resume capture"
  }

  private func restartDaemon() {
    guard !DaemonController.shared.restart(force: true) else { return }
    let alert = NSAlert()
    alert.messageText = "This daemon is managed outside OpenAGI"
    alert.informativeText = "Another process owns port 43210. Restart it from the terminal or service manager that launched it; OpenAGI will not terminate an external process."
    alert.alertStyle = .informational
    alert.addButton(withTitle: "OK")
    alert.runModal()
  }

  private func copyAuthToken() {
    guard let token = state.authToken(), !token.isEmpty else { return }
    let pb = NSPasteboard.general
    pb.clearContents()
    pb.setString(token, forType: .string)
  }

  private func openPhonePairing() {
    PhonePairingWindowController.shared.show(state: state)
  }

  // Updates / quit
  private var footerSection: some View {
    Group {
      if !state.findings.isEmpty {
        Text("⚠ \(state.findings.count) finding(s)").disabled(true).font(.caption)
      }
      Text("OpenAGI \(Self.versionString)").disabled(true).font(.caption)
      Button("Check for Updates…") { updates.checkForUpdates() }
      Menu("Updates") {
        if updates.isEnabled {
          if let warning = updates.installLocationWarning {
            Text(warning).disabled(true).font(.caption)
            Divider()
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
          Divider()
          Button("Check now…") { updates.checkForUpdates() }
        } else {
          Button("About auto-updates…") { updates.checkForUpdates() }
        }
      }
      Button("Quick Ask  ⌥Space") { OverlayController.shared.toggle() }
      Toggle("Enable Quick Ask", isOn: Binding(
        get: { quickAskEnabled },
        set: { newValue in
          quickAskEnabled = newValue
          OverlayController.setEnabled(newValue)
        }
      ))
      Toggle("Show in Dock", isOn: Binding(
        get: { state.showsInDock },
        set: { state.setShowsInDock($0) }
      ))
      Toggle("Open at Login", isOn: Binding(
        get: { state.loginItemEnabled },
        set: { state.setLoginItemEnabled($0) }
      ))
      Divider()
      Button("Quit OpenAGI") {
        NSApp.terminate(nil)
      }
    }
  }

  // Bundle short version + build number, stamped by build-mac-app.sh.
  // Shown in the menu so it's never ambiguous which build is running
  // (especially useful when alternating between local dev builds and
  // the released .dmg from /Applications).
  private static let versionString: String = {
    let info = Bundle.main.infoDictionary
    let v = (info?["CFBundleShortVersionString"] as? String) ?? "?"
    let b = (info?["CFBundleVersion"] as? String) ?? ""
    return b.isEmpty || b == "__BUILD__" ? "v\(v)" : "v\(v) (\(b))"
  }()
}
