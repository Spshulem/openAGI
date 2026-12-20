import AppKit
import SwiftUI

extension View {
  /// ⇧↩ starts a new line in the draft; ↩ alone still sends.
  ///
  /// A multi-line SwiftUI TextField on macOS is an NSTextField whose field
  /// editor takes Return itself (ending editing, which is onSubmit) before
  /// SwiftUI's onKeyPress sees it, so Shift-Return sent the message. A key
  /// monitor behind the field takes ⇧↩ first, while this field is being
  /// edited, and asks the field editor for a line break at the caret (as
  /// ⌥↩ does in any Cocoa text field), which keeps the selection and undo.
  func shiftReturnInsertsNewline() -> some View {
    background(ShiftReturnNewlineMonitor())
  }
}

enum ComposerKeyHandling {
  /// Shift-Return, and only that: ⌥↩ and ⌘↩ keep their own meanings
  /// (send with the other busy behavior; save a queued edit).
  static func insertsNewline(_ modifiers: EventModifiers) -> Bool {
    modifiers.contains(.shift) && !modifiers.contains(.option) && !modifiers.contains(.command) && !modifiers.contains(.control)
  }

  static func insertsNewline(_ flags: NSEvent.ModifierFlags) -> Bool {
    let flags = flags.intersection(.deviceIndependentFlagsMask)
    return flags.contains(.shift) && !flags.contains(.option) && !flags.contains(.command) && !flags.contains(.control)
  }

  /// Return on the main keyboard or Enter on the keypad.
  static func isReturn(_ keyCode: UInt16) -> Bool { keyCode == 36 || keyCode == 76 }
}

/// Sits behind one text field. While it is in a window it watches key-downs
/// there; a ⇧↩ meant for the field it sits behind becomes a line break.
private struct ShiftReturnNewlineMonitor: NSViewRepresentable {
  func makeNSView(context: Context) -> MonitorView { MonitorView() }
  func updateNSView(_ nsView: MonitorView, context: Context) {}

  final class MonitorView: NSView {
    private var monitor: Any?

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func viewDidMoveToWindow() {
      super.viewDidMoveToWindow()
      if let monitor { NSEvent.removeMonitor(monitor) }
      monitor = nil
      guard window != nil else { return }
      monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
        guard let self else { return event }
        return self.handle(event) ? nil : event
      }
    }

    deinit {
      if let monitor { NSEvent.removeMonitor(monitor) }
    }

    /// True when it inserted the line break (the event is consumed).
    private func handle(_ event: NSEvent) -> Bool {
      guard let window, event.window === window,
            ComposerKeyHandling.isReturn(event.keyCode),
            ComposerKeyHandling.insertsNewline(event.modifierFlags),
            let editor = window.firstResponder as? NSTextView, editor.isFieldEditor,
            let field = editor.delegate as? NSTextField, field.isEditable
      else { return false }
      // Only the field this view sits behind: another field in the window
      // (a single-line search box) keeps its own Return.
      let fieldFrame = field.convert(field.bounds, to: nil)
      let mine = convert(bounds, to: nil)
      guard fieldFrame.intersects(mine) else { return false }
      editor.insertNewlineIgnoringFieldEditor(nil)
      return true
    }
  }
}
