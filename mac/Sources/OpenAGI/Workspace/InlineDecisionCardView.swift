import SwiftUI

/// Native inline visual decision card for Supervisor chat and the right-hand rail.
/// Displays Before → After diffs, inline media/wipe sliders, risk badges, and one-click options.
struct InlineDecisionCardView: View {
  let card: SyncedDecisionCard
  var compact: Bool = false
  let onSelectOption: (String) -> Void
  var onSendSecret: ((String?, String?) -> Void)? = nil
  var onInspectThread: ((String) -> Void)? = nil

  @ObservedObject private var appearance = WorkspaceAppearanceStore.shared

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
    case "approval": return appearance.caution
    case "secret_request": return appearance.caution
    case "before_after", "visual_compare": return appearance.accent
    default: return appearance.inkSecondary
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: compact ? 8 : 10) {
      // Header + Badges
      HStack(alignment: .top, spacing: 8) {
        Image(systemName: kindIcon)
          .font(.system(size: compact ? 12 : 13, weight: .semibold))
          .foregroundStyle(kindColor)
          .padding(.top, 2)

        VStack(alignment: .leading, spacing: 3) {
          Text(card.title)
            .font(.system(size: compact ? 12 : 13, weight: .semibold))
            .foregroundStyle(appearance.ink)
            .fixedSize(horizontal: false, vertical: true)

          if !card.badges.isEmpty {
            HStack(spacing: 5) {
              ForEach(card.badges) { badge in
                badgePill(badge)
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
              .font(.system(size: 10.5, weight: .medium))
              .foregroundStyle(appearance.muted)
          }
          .buttonStyle(.plain)
          .help("Open target session")
        }
      }

      if let summary = card.summary, !summary.isEmpty {
        Text(summary)
          .font(.system(size: compact ? 11.5 : 12.5))
          .foregroundStyle(appearance.inkSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }

      // Inline visual media (uses BeforeAfterComparisonView slider when paired)
      if !card.media.isEmpty {
        InlineVisualGalleryView(
          items: card.media.map(\.asInlineVisual),
          compact: compact
        )
      }

      // Structured Before -> After comparison columns
      if card.before != nil || card.after != nil {
        comparisonSection
      }

      if let rec = card.recommendation, !rec.isEmpty {
        HStack(alignment: .top, spacing: 6) {
          Image(systemName: "sparkles")
            .font(.system(size: 10.5, weight: .semibold))
            .foregroundStyle(appearance.accent)
            .padding(.top, 2)
          Text(rec)
            .font(.system(size: compact ? 11 : 11.5, weight: .medium))
            .foregroundStyle(appearance.inkSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(appearance.accent.opacity(0.08), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
      }

      // Action buttons
      if !card.options.isEmpty || card.kind == "secret_request" {
        actionRow
      }
    }
    .padding(compact ? 10 : 12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(appearance.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 10, style: .continuous)
        .strokeBorder(card.kind == "secret_request" ? appearance.caution.opacity(0.45) : appearance.edgeStrong, lineWidth: 0.75)
    )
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
      HStack(alignment: .top, spacing: 8) {
        if let before = card.before {
          comparisonColumn(side: before, isAfter: false)
        }
        if let after = card.after {
          comparisonColumn(side: after, isAfter: true)
        }
      }
    }
  }

  private func comparisonColumn(side: SyncedDecisionCard.ComparisonSide, isAfter: Bool) -> some View {
    VStack(alignment: .leading, spacing: 5) {
      HStack(spacing: 5) {
        Circle()
          .fill(isAfter ? appearance.accent : appearance.muted)
          .frame(width: 6, height: 6)
        Text(side.label.uppercased())
          .font(.system(size: 9.5, weight: .bold))
          .tracking(0.5)
          .foregroundStyle(isAfter ? appearance.accent : appearance.muted)
      }
      ForEach(Array(side.points.enumerated()), id: \.offset) { _, point in
        HStack(alignment: .top, spacing: 5) {
          Text(isAfter ? "+" : "−")
            .font(.system(size: 11, weight: .semibold, design: .monospaced))
            .foregroundStyle(isAfter ? appearance.accent : appearance.muted)
          Text(point)
            .font(.system(size: compact ? 11 : 11.5))
            .foregroundStyle(appearance.ink)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
    }
    .padding(8)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(
      (isAfter ? appearance.accent.opacity(0.06) : appearance.surfaceActive.opacity(0.55)),
      in: RoundedRectangle(cornerRadius: 7, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 7, style: .continuous)
        .strokeBorder(isAfter ? appearance.accent.opacity(0.25) : appearance.edge, lineWidth: 0.5)
    )
  }

  private func badgePill(_ badge: SyncedDecisionCard.Badge) -> some View {
    let fg: Color
    let bg: Color
    switch badge.tone {
    case "good":
      fg = appearance.accent
      bg = appearance.accent.opacity(0.14)
    case "warn":
      fg = appearance.caution
      bg = appearance.caution.opacity(0.14)
    case "danger":
      fg = .red
      bg = Color.red.opacity(0.14)
    default:
      fg = appearance.inkSecondary
      bg = appearance.surfaceActive
    }
    return Text(badge.label)
      .font(.system(size: 10, weight: .semibold))
      .foregroundStyle(fg)
      .padding(.horizontal, 6)
      .padding(.vertical, 2)
      .background(bg, in: Capsule())
  }

  private var actionRow: some View {
    ViewThatFits(in: .horizontal) {
      HStack(spacing: 6) { buttons }
      VStack(alignment: .leading, spacing: 6) { buttons }
    }
  }

  @ViewBuilder
  private var buttons: some View {
    if card.kind == "secret_request", let onSendSecret {
      WorkspaceActionButton(prominent: true, tintColor: appearance.caution, small: true) {
        onSendSecret(card.targetThreadKey, card.envName)
      } label: {
        Label(
          card.envName.map { "Send \($0) (Masked)…" } ?? "Send Secret (Masked)…",
          systemImage: "key.fill"
        )
        .lineLimit(1)
      }
    }
    ForEach(card.options) { option in
      WorkspaceActionButton(
        prominent: option.style == "primary",
        tintColor: option.style == "destructive" ? .red : nil,
        small: true
      ) {
        onSelectOption(option.reply)
      } label: {
        Text(option.label)
          .lineLimit(1)
      }
    }
  }
}
