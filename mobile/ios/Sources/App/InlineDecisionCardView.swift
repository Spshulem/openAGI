import SwiftUI

/// Native inline visual decision card for iOS Supervisor chat.
/// Displays Before → After diffs, inline media / wipe sliders, tone badges,
/// recommendation callout, one-tap option replies, and masked secret triggers.
struct InlineDecisionCardView: View {
    let card: DecisionCardItem
    var compact: Bool = false
    var isDisabled: Bool = false
    let onSelectOption: (String) -> Void
    var onSendSecret: ((String?, String?) -> Void)? = nil
    var onInspectThread: ((String) -> Void)? = nil

    private var kindIcon: String {
        switch card.kind {
        case "before_after": return "arrow.left.arrow.right.square.fill"
        case "visual_compare": return "photo.on.rectangle.angled"
        case "approval": return "checkmark.shield.fill"
        case "secret_request": return "key.fill"
        default: return "square.grid.2x2.fill"
        }
    }

    private var kindColor: Color {
        switch card.kind {
        case "approval", "secret_request": return Theme.caution
        case "before_after", "visual_compare": return Theme.live
        default: return Theme.muted
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: compact ? 8 : 10) {
            // Header + Badges
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: kindIcon)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(kindColor)
                    .padding(.top, 2)

                VStack(alignment: .leading, spacing: 4) {
                    Text(card.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Theme.ink)
                        .fixedSize(horizontal: false, vertical: true)

                    if !card.badges.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 5) {
                                ForEach(card.badges) { badge in
                                    badgePill(badge)
                                }
                            }
                        }
                    }
                }
                Spacer(minLength: 0)

                if let tk = card.targetThreadKey, !tk.isEmpty, let onInspectThread {
                    Button {
                        onInspectThread(tk)
                    } label: {
                        Text("Inspect →")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(Theme.muted)
                    }
                    .buttonStyle(.plain)
                }
            }

            if let summary = card.summary, !summary.isEmpty {
                Text(summary)
                    .font(.footnote)
                    .foregroundStyle(Theme.ink.opacity(0.86))
                    .fixedSize(horizontal: false, vertical: true)
            }

            // Inline visual media (uses BeforeAfterComparisonView slider when paired)
            if !card.media.isEmpty {
                InlineVisualGalleryView(items: card.media, compact: compact)
            }

            // Structured Before -> After comparison columns
            if card.before != nil || card.after != nil {
                comparisonSection
            }

            if let rec = card.recommendation, !rec.isEmpty {
                HStack(alignment: .top, spacing: 6) {
                    Image(systemName: "sparkles")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Theme.live)
                        .padding(.top, 2)
                    Text(rec)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(Theme.ink.opacity(0.88))
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.live.opacity(0.10), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            }

            if !card.options.isEmpty || (card.kind == "secret_request" && onSendSecret != nil) {
                actionRow
            }
        }
        .padding(compact ? 10 : 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(
                    card.kind == "secret_request" ? Theme.caution.opacity(0.55) : Theme.edge,
                    lineWidth: 1
                )
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("inline-decision-card")
    }

    @ViewBuilder
    private var comparisonSection: some View {
        if compact {
            VStack(alignment: .leading, spacing: 6) {
                if let before = card.before {
                    comparisonColumn(side: before, isAfter: false)
                }
                if let after = card.after {
                    comparisonColumn(side: after, isAfter: true)
                }
            }
        } else {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .top, spacing: 8) {
                    if let before = card.before {
                        comparisonColumn(side: before, isAfter: false)
                    }
                    if let after = card.after {
                        comparisonColumn(side: after, isAfter: true)
                    }
                }
                VStack(alignment: .leading, spacing: 6) {
                    if let before = card.before {
                        comparisonColumn(side: before, isAfter: false)
                    }
                    if let after = card.after {
                        comparisonColumn(side: after, isAfter: true)
                    }
                }
            }
        }
    }

    private func comparisonColumn(side: DecisionCardItem.ComparisonSide, isAfter: Bool) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 5) {
                Circle()
                    .fill(isAfter ? Theme.live : Theme.muted)
                    .frame(width: 6, height: 6)
                Text(side.label.uppercased())
                    .font(.caption2.weight(.bold))
                    .tracking(0.4)
                    .foregroundStyle(isAfter ? Theme.live : Theme.muted)
            }
            ForEach(Array(side.points.enumerated()), id: \.offset) { _, point in
                HStack(alignment: .top, spacing: 5) {
                    Text(isAfter ? "+" : "−")
                        .font(.caption.monospaced().weight(.semibold))
                        .foregroundStyle(isAfter ? Theme.live : Theme.muted)
                    Text(point)
                        .font(.caption)
                        .foregroundStyle(Theme.ink)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .padding(8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            isAfter ? Theme.live.opacity(0.08) : Theme.surfaceFill,
            in: RoundedRectangle(cornerRadius: 8, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .strokeBorder(isAfter ? Theme.live.opacity(0.28) : Theme.edge, lineWidth: 0.75)
        )
    }

    private func badgePill(_ badge: DecisionCardItem.Badge) -> some View {
        let fg: Color
        let bg: Color
        switch badge.tone.lowercased() {
        case "good":
            fg = Theme.live
            bg = Theme.live.opacity(0.14)
        case "warn":
            fg = Theme.caution
            bg = Theme.caution.opacity(0.14)
        case "danger":
            fg = Theme.alert
            bg = Theme.alert.opacity(0.14)
        default:
            fg = Theme.muted
            bg = Theme.surfaceFill
        }
        return Text(badge.label)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(fg)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(bg, in: Capsule())
    }

    private var actionRow: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) { buttons }
            VStack(alignment: .leading, spacing: 8) { buttons }
        }
    }

    @ViewBuilder
    private var buttons: some View {
        if card.kind == "secret_request", let onSendSecret {
            Button {
                onSendSecret(card.targetThreadKey, card.envName)
            } label: {
                Label(
                    card.envName.map { "Send \($0) (Masked)…" } ?? "Send Secret (Masked)…",
                    systemImage: "key.fill"
                )
                .font(.footnote.weight(.semibold))
                .lineLimit(1)
            }
            .buttonStyle(.borderedProminent)
            .tint(Theme.caution)
            .controlSize(.small)
            .disabled(isDisabled)
            .accessibilityIdentifier("inline-decision-card-secret-btn")
        }

        ForEach(card.options) { option in
            optionButton(option)
        }
    }

    @ViewBuilder
    private func optionButton(_ option: DecisionCardItem.Option) -> some View {
        let style = option.style.lowercased()
        let base = Button {
            onSelectOption(option.reply)
        } label: {
            Text(option.label)
                .font(.footnote.weight(.semibold))
                .lineLimit(1)
        }
        .controlSize(.small)
        .disabled(isDisabled)
        .accessibilityIdentifier("inline-decision-card-option")

        if style == "primary" {
            base.buttonStyle(.borderedProminent).tint(Theme.live)
        } else if style == "destructive" {
            base.buttonStyle(.borderedProminent).tint(Theme.alert)
        } else {
            base.buttonStyle(.bordered)
        }
    }
}
