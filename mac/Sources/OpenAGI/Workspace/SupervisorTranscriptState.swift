import SupervisorChannelsKit

/// What the Supervisor conversation pane shows when it has no messages to
/// draw. A conversation that has not loaded yet, one main could not be
/// reached for, and one that is genuinely empty each say so, so none of them
/// reads as a blank pane or as the first-run welcome.
enum SupervisorTranscriptState: Equatable {
  /// Messages to draw.
  case messages
  /// History has not been read yet.
  case loading
  /// History has never been read, and main is out of reach.
  case unreachable
  /// Main answered: there are no messages yet.
  case empty

  static func make(messageCount: Int, link: HubLink) -> SupervisorTranscriptState {
    if messageCount > 0 { return .messages }
    switch link {
    case .reachable(lastSync: nil):
      return .loading
    case .unreachable(since: _, lastSync: nil):
      return .unreachable
    case .reachable, .unreachable:
      return .empty
    }
  }
}

extension SupervisorTranscriptState {
  /// True when a history read replaced the conversation rather than adding
  /// to it: it went from empty to messages or back, or the new messages
  /// share none with the old ones (a different window, a restarted or
  /// failed-over main). The scroll view's offset and its lazy content
  /// estimate belong to the old conversation then, and keeping them is what
  /// left the pane blank. New messages appended, the oldest dropping off the
  /// 50-message window, or a local message swapped for main's copy keep ids
  /// in common and are not a replacement.
  static func replacesConversation(old: [String], new: [String]) -> Bool {
    if old.isEmpty != new.isEmpty { return true }
    if old.isEmpty { return false }
    return Set(old).isDisjoint(with: new)
  }

  /// The pane is blank: there are messages, but none of them, nor the end
  /// of the conversation, is on screen.
  static func isBlank(messageIDs: [String], visibleMessageIDs: Set<String>, bottomVisible: Bool) -> Bool {
    guard !messageIDs.isEmpty, !bottomVisible else { return false }
    return visibleMessageIDs.isDisjoint(with: messageIDs)
  }
}

/// The Supervisor transcript's on-screen message ids. A reference type held
/// in @State so rows can update it while scrolling without re-rendering the
/// workspace.
final class TranscriptVisibility {
  var ids: Set<String> = []
}
