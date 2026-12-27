import SwiftUI

/// Compact pointer card rendered inside Chat for a decision that lives in Inbox.
/// PR 2b removes inline decision forms/option buttons from Chat: decisions are
/// answered in one place (Inbox) so every surface shares one ID, form, and count.
struct InlineDecisionCardView: View {
    @Environment(AppModel.self) private var model
    let card: DecisionCardItem
    var compact: Bool = false
    var isDisabled: Bool = false
    let onSelectOption: (String) -> Void
    var onSendSecret: ((String?, String?) -> Void)? = nil
    var onInspectThread: ((String) -> Void)? = nil
    var onOpenInInbox: ((String?) -> Void)? = nil

    private var effectiveResolvedStatus: String? {
        model.liveResolvedStatus(for: card)
    }

    private var isResolved: Bool {
        guard let status = effectiveResolvedStatus?.trimmingCharacters(in: .whitespacesAndNewlines),
              !status.isEmpty else { return false }
        return true
    }

    private var resolvedLabel: String {
        switch effectiveResolvedStatus?.lowercased() {
        case "answered": return "Answered in Inbox"
        case "dismissed": return "Dismissed"
        case "merged": return "Merged"
        case "closed": return "Handled in Inbox"
        default: return "Resolved"
        }
    }

    private var kindIcon: String {
        if isResolved { return "checkmark.circle.fill" }
        switch card.kind {
        case "before_after": return "arrow.left.arrow.right.square.fill"
        case "visual_compare": return "photo.on.rectangle.angled"
        case "approval": return "checkmark.shield.fill"
        case "secret_request": return "key.fill"
        default: return "tray.fill"
        }
    }

    private var kindColor: Color {
        if isResolved { return Theme.muted }
        switch card.kind {
        case "approval", "secret_request": return Theme.caution
        case "before_after", "visual_compare": return Theme.live
        default: return Theme.live
        }
    }

    var body: some View {
        HStack(alignment: .center, spacing: 10) {
            Image(systemName: kindIcon)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(kindColor)

            VStack(alignment: .leading, spacing: 2) {
                Text(card.title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(isResolved ? Theme.muted : Theme.ink)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                if isResolved {
                    Text(resolvedLabel)
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                } else if let summary = card.summary, !summary.isEmpty {
                    Text(summary)
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                        .lineLimit(1)
                }
            }

            Spacer(minLength: 6)

            if !isResolved {
                if card.kind == "secret_request", let onSendSecret {
                    Button {
                        onSendSecret(card.targetThreadKey, card.envName)
                    } label: {
                        Label("Enter", systemImage: "key.fill")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .tint(Theme.caution)
                    .disabled(isDisabled)
                    .accessibilityIdentifier("inline-decision-secret-\(card.id)")
                } else {
                    Button {
                        openTarget()
                    } label: {
                        HStack(spacing: 3) {
                            Text("Review in Inbox")
                            Image(systemName: "chevron.right")
                                .font(.caption2.weight(.semibold))
                        }
                        .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .tint(Theme.live)
                    .accessibilityIdentifier("inline-decision-open-inbox-\(card.id)")
                }
            }
        }
        .padding(.horizontal, compact ? 10 : 12)
        .padding(.vertical, compact ? 8 : 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(isResolved ? Theme.edge.opacity(0.6) : kindColor.opacity(0.28), lineWidth: 1)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("inline-decision-card-\(card.id)")
    }

    private func openTarget() {
        if let onOpenInInbox {
            onOpenInInbox(card.questionId)
            return
        }
        if let qid = card.questionId, !qid.isEmpty {
            model.requestedInboxCardID = qid
            model.selectedTab = .inbox
            return
        }
        if let tk = card.targetThreadKey, !tk.isEmpty, let onInspectThread {
            onInspectThread(tk)
            return
        }
        model.selectedTab = .inbox
    }
}
