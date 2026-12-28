import AppKit
import Foundation

// Lightweight activity stream — NSWorkspace app activations + periodic
// frontmost window-title polls via Accessibility API. No screen recording,
// no keystroke access; only the same data shown in Mission Control.

@MainActor
final class ActivityTracker {
  static let shared = ActivityTracker()

  private var observer: NSObjectProtocol?
  private var pollTimer: Timer?
  private var lastApp: String?
  private var lastWindow: String?
  private var focusGeneration: UInt64 = 0
  private var pollInFlight = false

  func start() {
    if observer != nil { return }
    let center = NSWorkspace.shared.notificationCenter
    observer = center.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { [weak self] note in
      guard let self else { return }
      let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
      let pid = app?.processIdentifier ?? 0
      let bundleId = app?.bundleIdentifier
      let name = app?.localizedName
      Task { @MainActor in
        self.handleAppFocus(pid: pid, bundleId: bundleId, name: name, fromPoll: false)
      }
    }
    pollTimer = Timer.scheduledTimer(withTimeInterval: 5.0, repeats: true) { [weak self] _ in
      guard let self else { return }
      Task { @MainActor in self.pollFrontmostWindow() }
    }
    pollFrontmostWindow()
  }

  func stop() {
    focusGeneration &+= 1
    if let observer { NSWorkspace.shared.notificationCenter.removeObserver(observer) }
    observer = nil
    pollTimer?.invalidate()
    pollTimer = nil
    pollInFlight = false
  }

  private func handleAppFocus(pid: pid_t, bundleId: String?, name: String?, fromPoll: Bool) {
    guard CaptureSettings.shared.isActiveNow() else { return }
    if fromPoll {
      guard !pollInFlight else { return }
      pollInFlight = true
    }
    focusGeneration &+= 1
    let gen = focusGeneration
    let appLabel = bundleId ?? name ?? "(unknown)"
    Task { @MainActor [weak self] in
      let title = await Task.detached(priority: .utility) {
        Self.readWindowTitle(for: pid)
      }.value
      guard let self else { return }
      if fromPoll {
        self.pollInFlight = false
      }
      guard self.focusGeneration == gen, CaptureSettings.shared.isActiveNow() else { return }
      if CaptureSettings.shared.isExcluded(bundleId: bundleId, windowTitle: title) {
        self.lastApp = appLabel
        self.lastWindow = nil
        return
      }
      if appLabel == self.lastApp && title == self.lastWindow { return }
      self.lastApp = appLabel
      self.lastWindow = title
      CaptureStorage.shared.recordActivity(at: Date(), app: appLabel, window: title, event: "focus")
    }
  }

  private func pollFrontmostWindow() {
    guard CaptureSettings.shared.isActiveNow() else { return }
    let app = NSWorkspace.shared.frontmostApplication
    handleAppFocus(
      pid: app?.processIdentifier ?? 0,
      bundleId: app?.bundleIdentifier,
      name: app?.localizedName,
      fromPoll: true
    )
  }

  // Read the active window's title via Accessibility off the main thread.
  // Returns nil when permission isn't granted (graceful degradation).
  nonisolated private static func readWindowTitle(for frontPid: pid_t) -> String? {
    guard frontPid != 0, AXIsProcessTrusted() else { return nil }
    let appElement = AXUIElementCreateApplication(frontPid)
    var window: AnyObject?
    if AXUIElementCopyAttributeValue(appElement, kAXFocusedWindowAttribute as CFString, &window) == .success,
       let win = window {
      var title: AnyObject?
      if AXUIElementCopyAttributeValue(win as! AXUIElement, kAXTitleAttribute as CFString, &title) == .success {
        return title as? String
      }
    }
    return nil
  }
}
