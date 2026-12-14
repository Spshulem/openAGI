import SwiftUI

struct ComposerModelButton: View {
    let name: String
    let compactName: String
    let effort: String?
    let open: () -> Void

    var body: some View {
        Button(action: open) {
            ViewThatFits(in: .horizontal) {
                if let effort {
                    Text("\(name) \(effort)").fixedSize()
                }
                Text(name).fixedSize()
                Text(compactName).minimumScaleFactor(0.8)
            }
            .font(.caption.weight(.medium))
            .lineLimit(1)
            .foregroundStyle(Theme.muted)
            .frame(maxWidth: .infinity, minHeight: 44)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Chat settings")
        .accessibilityValue([name, effort].compactMap { $0 }.joined(separator: ", "))
        .accessibilityIdentifier("supervisor-chat-model")
    }
}

// Stable children (the field always second) keep the native editor and its selection alive when
// a fold or Dynamic Type moves the controls onto their own row.
struct ComposerLayout: Layout {
    var prefersSeparateControls: Bool
    var rightToLeft: Bool
    var compact = false
    var hasModelButton = false
    private let control: CGFloat = 44
    private var gap: CGFloat { compact ? 0 : 8 }

    // Attachment, editor, optional model label, then dictation/voice/send.
    // Measure the actual input pane, which can be just one side of a fold.
    private func dimensions(width: CGFloat, subviews: Subviews) -> (separate: Bool, field: CGSize, model: CGFloat) {
        let buttons = subviews.count - (hasModelButton ? 2 : 1)
        let available = max(0, width - CGFloat(buttons) * (control + gap))
        // Keep short drafts inline. On narrow panes give the editor the whole
        // first line and share the controls row with the model, like a long draft.
        let separate = prefersSeparateControls || available < (hasModelButton ? 120 + control : 140)
        let modelWidth = hasModelButton ? min(148, separate ? available : max(control, available - 140)) : 0
        let fieldWidth = separate ? width : available - modelWidth
        let field = subviews[1].sizeThatFits(.init(width: fieldWidth, height: nil))
        if hasModelButton, !separate, field.height > control {
            let expanded = subviews[1].sizeThatFits(.init(width: width, height: nil))
            return (true, CGSize(width: width, height: expanded.height), min(148, available))
        }
        return (separate, CGSize(width: fieldWidth, height: field.height), modelWidth)
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard subviews.count >= 3 else { return .zero }
        let width = proposal.width ?? 360
        let (separate, field, _) = dimensions(width: width, subviews: subviews)
        return CGSize(width: width, height: separate ? field.height + gap + control : max(field.height, control))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard subviews.count >= 3 else { return }
        let trailing = subviews.count - (hasModelButton ? 3 : 2)
        let (separate, field, modelWidth) = dimensions(width: bounds.width, subviews: subviews)
        let controlY = separate ? field.height + gap : bounds.height - control
        var frames = [
            CGRect(x: 0, y: controlY, width: control, height: control),
            CGRect(x: separate ? 0 : control + gap, y: separate ? 0 : (bounds.height - field.height) / 2,
                   width: field.width, height: field.height)
        ]
        if hasModelButton {
            frames.append(CGRect(x: separate ? control : frames[1].maxX,
                                 y: controlY, width: modelWidth, height: control))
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
