import CoreGraphics

// The conversation column: lines meet the pane's edges on phones and the Duo
// (a reply starts at the left, your message ends at the right); only a very
// wide window keeps a centered reading column, as Paseo does on desktop.
enum ChatColumn {
    static let maxWidth: CGFloat = 960
}

// The queue tray above the composer: one line when folded, a capped list
// when open, so it never covers the conversation or pushes the composer off.
enum ChatQueueTray {
    // Open by default for one or two messages, folded for more; the owner's
    // choice wins; editing a queued message always shows it.
    static func isOpen(choice: Bool?, count: Int, editing: Bool) -> Bool {
        if editing { return true }
        return choice ?? (count <= 2)
    }

    static func title(count: Int, editing: Bool) -> String {
        editing ? "Queued (\(count)) · waiting for your edit" : "Queued (\(count))"
    }

    static func collapsedHint(count: Int, open: Bool, editing: Bool) -> String? {
        guard !open, !editing, count >= 3 else { return nil }
        return "Tap to expand"
    }
}
