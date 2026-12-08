import AppKit
import SwiftUI

extension View {
  /// ⇧↩ starts a new line in the draft; ↩ alone still sends.
  ///
  /// A multi-line SwiftUI TextField on macOS submits on Return whatever the
  /// modifiers, so Shift-Return sent the message. This asks the field
  /// editor to insert a line break at the caret (the same action as ⌥↩ in
  /// any Cocoa text field), which keeps the selection and undo.
  func shiftReturnInsertsNewline() -> some View {
    onKeyPress(.return, phases: .down) { press in
      guard ComposerKeyHandling.insertsNewline(press.modifiers) else { return .ignored }
      return NSApp.sendAction(#selector(NSResponder.insertNewlineIgnoringFieldEditor(_:)), to: nil, from: nil)
        ? .handled : .ignored
    }
  }
}

enum ComposerKeyHandling {
  /// Shift-Return, and only that: ⌥↩ and ⌘↩ keep their own meanings
  /// (send with the other busy behavior; save a queued edit).
  static func insertsNewline(_ modifiers: EventModifiers) -> Bool {
    modifiers.contains(.shift) && !modifiers.contains(.option) && !modifiers.contains(.command) && !modifiers.contains(.control)
  }
}
