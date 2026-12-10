import SwiftUI
import SupervisorChannelsKit

// One line directly above the Supervisor composer saying who gets the
// message and what it is about ("To Supervisor · about Fix CI on #12"),
// with a 44 pt clear button. When the decision being discussed closes
// elsewhere, it says so once instead of silently retargeting the next
// message. Collapsed while typing or not, it never grows past one line.
struct SupervisorRecipientLine: View {
    let recipient: SupervisorRecipient
    let droppedTitle: String?
    var showsGeneral = true
    let onClear: () -> Void
    let onDismissDropped: () -> Void

    var body: some View {
        if let droppedTitle {
            row(
                icon: "checkmark.circle",
                text: "“\(droppedTitle)” is no longer open. Your next message isn’t about it.",
                tint: Theme.muted,
                button: ("Dismiss", "xmark", onDismissDropped, "supervisor-recipient-dismiss")
            )
            .accessibilityIdentifier("supervisor-recipient-dropped")
        } else if recipient.kind == .thread {
            let chipText = "Replying to \(recipient.subject ?? "agent")"
            row(
                icon: "arrowshape.turn.up.left.fill",
                text: chipText,
                tint: Theme.live,
                button: ("Stop replying about \(recipient.subject ?? "this item")", "xmark.circle.fill", onClear, "supervisor-recipient-clear"),
                chipStyled: true
            )
            .accessibilityIdentifier("supervisor-recipient")
        } else if recipient.kind != .general {
            row(
                icon: "arrowshape.turn.up.left.fill",
                text: recipient.label,
                tint: Theme.live,
                button: ("Stop replying about \(recipient.subject ?? "this item")", "xmark.circle.fill", onClear, "supervisor-recipient-clear"),
                chipStyled: false
            )
            .accessibilityIdentifier("supervisor-recipient")
        } else if showsGeneral {
            // A decision is on screen but not attached: say so, so a general
            // question is never read as an answer to it.
            row(icon: "binoculars", text: "\(recipient.label) · no decision attached", tint: Theme.muted, button: nil, chipStyled: false)
                .accessibilityIdentifier("supervisor-recipient")
        }
    }

    private func row(icon: String, text: String, tint: Color,
                     button: (label: String, symbol: String, action: () -> Void, id: String)?,
                     chipStyled: Bool = false) -> some View {
        HStack(spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: icon)
                    .font(.caption2)
                    .foregroundStyle(tint)
                    .accessibilityHidden(true)
                Text(text)
                    .font(Theme.Typography.caption.weight(.medium))
                    .foregroundStyle(Theme.ink)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(droppedTitle == nil && recipient.kind != .general ? recipient.accessibilityLabel : text)
            .accessibilityIdentifier("supervisor-recipient-label")
            Spacer(minLength: 0)
            if let button {
                Button(action: button.action) {
                    Image(systemName: button.symbol)
                        .font(.footnote)
                        .foregroundStyle(Theme.muted)
                        .frame(width: 44, height: 44)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(button.label)
                .accessibilityIdentifier(button.id)
            }
        }
        .padding(.leading, chipStyled ? 10 : 4)
        .frame(minHeight: button == nil ? 28 : 44)
        .background {
            if chipStyled {
                RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                    .fill(Theme.surfaceFill)
            }
        }
        .overlay {
            if chipStyled {
                RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                    .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
            }
        }
        .accessibilityElement(children: .contain)
    }
}
