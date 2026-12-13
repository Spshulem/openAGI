import SwiftUI

// Stable children (the field always second) keep the native editor and its selection alive when
// a fold or Dynamic Type moves the controls onto their own row.
struct ComposerLayout: Layout {
    var prefersSeparateControls: Bool
    var rightToLeft: Bool
    var hasSettings = false
    private let control: CGFloat = 44
    private var gap: CGFloat { hasSettings ? 0 : 8 }

    // Attachment, editor, optional settings cluster, then dictation/voice/send.
    // Measure the actual input pane, which can be just one side of a fold.
    private func dimensions(width: CGFloat, subviews: Subviews) -> (separate: Bool, field: CGSize, settingsWidth: CGFloat) {
        let buttons = subviews.count - (hasSettings ? 2 : 1)
        let available = max(0, width - CGFloat(buttons) * (control + gap))
        let separate = prefersSeparateControls || available < (hasSettings ? 3 * control + 172 : 140)
        let settingsWidth = hasSettings ? (separate ? available : min(248, available - 172)) : 0
        let fieldWidth = separate ? width : available - settingsWidth
        let field = subviews[1].sizeThatFits(.init(width: fieldWidth, height: nil))
        return (separate, CGSize(width: fieldWidth, height: field.height), settingsWidth)
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard subviews.count >= 3 else { return .zero }
        let width = proposal.width ?? 360
        let (separate, field, _) = dimensions(width: width, subviews: subviews)
        return CGSize(width: width, height: separate ? field.height + gap + control : max(field.height, control))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard subviews.count >= 3 else { return }
        let trailing = subviews.count - (hasSettings ? 3 : 2)
        let (separate, field, settingsWidth) = dimensions(width: bounds.width, subviews: subviews)
        let controlY = separate ? field.height + gap : bounds.height - control
        var frames = [
            CGRect(x: 0, y: controlY, width: control, height: control),
            CGRect(x: separate ? 0 : control + gap, y: separate ? 0 : (bounds.height - field.height) / 2,
                   width: field.width, height: field.height)
        ]
        if hasSettings {
            frames.append(CGRect(x: control + (separate ? 0 : field.width), y: controlY, width: settingsWidth, height: control))
        }
        // Trailing controls end at the trailing edge, in their given order.
        for index in 0..<trailing {
            let fromEnd = CGFloat(trailing - index)
            frames.append(CGRect(x: bounds.width - fromEnd * control - (fromEnd - 1) * gap, y: controlY, width: control, height: control))
        }
        for (index, frame) in frames.enumerated() {
            let x = rightToLeft ? bounds.width - frame.maxX : frame.minX
            subviews[index].place(at: CGPoint(x: bounds.minX + x, y: bounds.minY + frame.minY),
                                 anchor: .topLeading, proposal: .init(frame.size))
        }
    }
}
