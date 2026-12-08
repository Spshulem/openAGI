import AppKit
import SwiftUI
import XCTest
@testable import OpenAGI

/// ⇧↩ adds a line to a message draft instead of sending it; ↩ still sends.
@MainActor
final class ComposerKeyHandlingTests: XCTestCase {
  func testOnlyShiftReturnStartsANewLine() {
    XCTAssertTrue(ComposerKeyHandling.insertsNewline(EventModifiers.shift))
    XCTAssertFalse(ComposerKeyHandling.insertsNewline(EventModifiers()), "Return sends")
    XCTAssertFalse(ComposerKeyHandling.insertsNewline(EventModifiers.option), "⌥↩ keeps its send-with-the-other-behavior meaning")
    XCTAssertFalse(ComposerKeyHandling.insertsNewline(EventModifiers.command), "⌘↩ keeps its save meaning")
    XCTAssertFalse(ComposerKeyHandling.insertsNewline(EventModifiers([.shift, .command])))
    // The same rule for AppKit's flags (caps lock and the like ignored).
    XCTAssertTrue(ComposerKeyHandling.insertsNewline(NSEvent.ModifierFlags([.shift, .capsLock])))
    XCTAssertFalse(ComposerKeyHandling.insertsNewline(NSEvent.ModifierFlags([.shift, .option])))
    XCTAssertTrue(ComposerKeyHandling.isReturn(36))
    XCTAssertTrue(ComposerKeyHandling.isReturn(76), "keypad Enter")
    XCTAssertFalse(ComposerKeyHandling.isReturn(48))
  }

  private final class Draft: ObservableObject {
    @Published var text = ""
    var submits = 0
  }

  private struct Composer: View {
    @ObservedObject var draft: Draft
    var body: some View {
      TextField("Message Supervisor", text: $draft.text, axis: .vertical)
        .shiftReturnInsertsNewline()
        .onSubmit { draft.submits += 1 }
        .frame(width: 320)
        .padding()
    }
  }

  /// Real keystrokes into a real multi-line TextField (needs a window
  /// session, so it runs on CI, where OPENAGI_UI_SNAPSHOT_DIR is set).
  func testShiftReturnAddsALineAndReturnStillSends() throws {
    guard ProcessInfo.processInfo.environment["OPENAGI_UI_SNAPSHOT_DIR"] != nil else {
      throw XCTSkip("Needs a window session (CI).")
    }
    _ = NSApplication.shared
    NSApp.setActivationPolicy(.regular)
    let draft = Draft()
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 400, height: 160),
                          styleMask: [.titled], backing: .buffered, defer: false)
    window.contentView = NSHostingView(rootView: Composer(draft: draft))
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    defer { window.orderOut(nil) }
    pump(0.5)

    let field = try XCTUnwrap(allViews(window.contentView!).compactMap { $0 as? NSTextField }.first { $0.isEditable })
    window.makeFirstResponder(field)
    pump(0.2)
    type("Line one", in: window)
    press(keyCode: 36, modifiers: .shift, in: window)
    type("line two", in: window)
    pump(0.3)
    XCTAssertEqual(draft.text, "Line one\nline two", "⇧↩ starts a new line in the draft")
    XCTAssertEqual(draft.submits, 0, "⇧↩ does not send")

    press(keyCode: 36, modifiers: [], in: window)
    pump(0.3)
    XCTAssertEqual(draft.submits, 1, "↩ still sends")
  }

  private func pump(_ seconds: TimeInterval) {
    RunLoop.main.run(until: Date().addingTimeInterval(seconds))
  }

  private func allViews(_ root: NSView) -> [NSView] {
    [root] + root.subviews.flatMap(allViews)
  }

  private func type(_ text: String, in window: NSWindow) {
    (window.firstResponder as? NSTextView)?.insertText(text, replacementRange: NSRange(location: NSNotFound, length: 0))
    pump(0.1)
  }

  private func press(keyCode: UInt16, modifiers: NSEvent.ModifierFlags, in window: NSWindow) {
    for type in [NSEvent.EventType.keyDown, .keyUp] {
      guard let event = NSEvent.keyEvent(with: type, location: .zero, modifierFlags: modifiers, timestamp: ProcessInfo.processInfo.systemUptime,
                                         windowNumber: window.windowNumber, context: nil, characters: "\r",
                                         charactersIgnoringModifiers: "\r", isARepeat: false, keyCode: keyCode) else { continue }
      NSApp.sendEvent(event)
    }
    pump(0.15)
  }
}
