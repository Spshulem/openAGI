import SwiftUI

struct ComposerModelButton: View {
    let name: String
    let compactName: String
    let effort: String?
    let open: () -> Void

    var body: some View {
        Button(action: open) {
            HStack(spacing: 5) {
                Image(systemName: "sparkles")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(Theme.live)
                    .accessibilityHidden(true)
                ViewThatFits(in: .horizontal) {
                    if let effort, !effort.isEmpty {
                        HStack(spacing: 4) {
                            Text(name).fontWeight(.semibold).foregroundStyle(Theme.ink)
                            Text(effort).foregroundStyle(Theme.muted)
                        }
                        .fixedSize()
                    }
                    Text(name).fontWeight(.semibold).foregroundStyle(Theme.ink).fixedSize()
                    Text(compactName).fontWeight(.semibold).foregroundStyle(Theme.ink).minimumScaleFactor(0.85)
                }
            }
            .font(.caption)
            .lineLimit(1)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(Theme.ink.opacity(0.07), in: Capsule())
            .overlay(Capsule().strokeBorder(Theme.edge.opacity(0.65), lineWidth: Theme.hairlineWidth))
            .frame(minHeight: 44)
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Select model")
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

    // Subview order:
    //   0: attachment (+)
    //   1: text editor
    //   2: optional model pill (when hasModelButton == true)
    //   rest: trailing controls (dictation, voice, send)
    //
    // When hasModelButton is true (Supervisor chat), the editor always gets the
    // full width on row 1, with `+`, the sparkle model+effort pill, and trailing
    // mic/voice/send controls cleanly underneath on row 2.
    private func dimensions(width: CGFloat, subviews: Subviews) -> (separate: Bool, field: CGSize, model: CGFloat) {
        let trailing = subviews.count - (hasModelButton ? 3 : 2)
        let trailingWidth = CGFloat(trailing) * control + CGFloat(max(0, trailing - 1)) * gap
        let available = max(0, width - control - gap - trailingWidth)
        let separate = hasModelButton || prefersSeparateControls || available < 140
        let maxModelWidth = max(control, width - control - trailingWidth - gap * 2)
        let measuredModel: CGFloat = {
            guard hasModelButton, subviews.count > 2 else { return 0 }
            let fit = subviews[2].sizeThatFits(.init(width: maxModelWidth, height: control)).width
            return min(maxModelWidth, max(control, fit))
        }()
        let fieldWidth = separate ? width : available
        let field = subviews[1].sizeThatFits(.init(width: fieldWidth, height: nil))
        return (separate, CGSize(width: fieldWidth, height: field.height), measuredModel)
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard subviews.count >= 3 else { return .zero }
        let width = proposal.width ?? 360
        let (separate, field, _) = dimensions(width: width, subviews: subviews)
        let rowGap: CGFloat = hasModelButton ? 2 : gap
        return CGSize(width: width, height: separate ? field.height + rowGap + control : max(field.height, control))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard subviews.count >= 3 else { return }
        let trailing = subviews.count - (hasModelButton ? 3 : 2)
        let (separate, field, modelWidth) = dimensions(width: bounds.width, subviews: subviews)
        let rowGap: CGFloat = hasModelButton ? 2 : gap
        let controlY = separate ? field.height + rowGap : bounds.height - control
        var frames = [
            CGRect(x: 0, y: controlY, width: control, height: control),
            CGRect(x: separate ? 0 : control + gap, y: separate ? 0 : (bounds.height - field.height) / 2,
                   width: field.width, height: field.height)
        ]
        if hasModelButton {
            frames.append(CGRect(x: control + (compact ? 2 : 4),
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
