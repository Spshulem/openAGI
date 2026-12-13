import Foundation

// The conversation column: lines meet the pane's edges on phones and the Duo
// (a reply starts at the left, your message ends at the right); only a very
// wide window keeps a centered reading column, as Paseo does on desktop.
enum ChatColumn {
    static let maxWidth: CGFloat = 960
}

// Follow the message, not its slot. If it leaves, prefer its next surviving
// neighbor, then a previous one, even when several messages leave at once.
enum ChatQueuePaging {
    static func selection(_ selected: UUID?, from old: [UUID], to new: [UUID], editing: UUID? = nil) -> UUID? {
        if let editing, new.contains(editing) { return editing }
        guard let selected else { return new.first }
        if new.contains(selected) { return selected }
        guard let index = old.firstIndex(of: selected) else { return new.first }
        let remaining = Set(new)
        return old.dropFirst(index + 1).first(where: remaining.contains)
            ?? old.prefix(index).last(where: remaining.contains)
            ?? new.first
    }

    static func swipeStep(_ translation: CGSize, rightToLeft: Bool) -> Int {
        let x = translation.width
        guard abs(x) > 28, abs(x) > abs(translation.height) * 1.2 else { return 0 }
        return (x < 0) != rightToLeft ? 1 : -1
    }
}
