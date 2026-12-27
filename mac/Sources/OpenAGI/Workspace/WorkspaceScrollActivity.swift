import AppKit
import Foundation

/// Tracks active AppKit live-scroll gestures across all `NSScrollView`s without
/// publishing SwiftUI state. Hover handlers check `isLiveScrolling` to skip
/// `mouseEntered`/`mouseExited` churn during trackpad/wheel scrolling.
@MainActor
final class WorkspaceScrollActivity {
  static let shared = WorkspaceScrollActivity()

  private var activeScrollCount = 0
  private var settleTask: Task<Void, Never>?
  private var observers: [NSObjectProtocol] = []
  private(set) var isLiveScrolling = false

  static var isLiveScrolling: Bool {
    shared.isLiveScrolling
  }

  /// Exposed for unit testing with custom settle durations and notification centers.
  init(
    notificationCenter: NotificationCenter = .default,
    settleNanoseconds: UInt64 = 120_000_000
  ) {
    let startObs = notificationCenter.addObserver(
      forName: NSScrollView.willStartLiveScrollNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      MainActor.assumeIsolated {
        self?.handleScrollStarted()
      }
    }
    let endObs = notificationCenter.addObserver(
      forName: NSScrollView.didEndLiveScrollNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      MainActor.assumeIsolated {
        self?.handleScrollEnded(settleNanoseconds: settleNanoseconds)
      }
    }
    observers = [startObs, endObs]
  }

  deinit {
    for obs in observers {
      NotificationCenter.default.removeObserver(obs)
    }
    settleTask?.cancel()
  }

  func handleScrollStarted() {
    settleTask?.cancel()
    settleTask = nil
    activeScrollCount += 1
    isLiveScrolling = true
  }

  func handleScrollEnded(settleNanoseconds: UInt64 = 120_000_000) {
    activeScrollCount = max(0, activeScrollCount - 1)
    guard activeScrollCount == 0 else { return }
    settleTask?.cancel()
    settleTask = Task { @MainActor [weak self] in
      if settleNanoseconds > 0 {
        try? await Task.sleep(nanoseconds: settleNanoseconds)
      }
      guard let self, !Task.isCancelled, self.activeScrollCount == 0 else { return }
      self.isLiveScrolling = false
      self.settleTask = nil
    }
  }
}
