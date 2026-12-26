import AppKit
import SwiftUI

/// Compact pointer card inside macOS Chat for a decision that lives in Inbox.
/// PR 2b removes inline option buttons/decision forms from Chat so every
/// decision has one ID, one form, and one count.
struct InlineDecisionCardView: View {
  let card: SyncedDecisionCard
  var compact: Bool = false
  let onSelectOption: (String) -> Void
  var onSendSecret: ((String?, String?) -> Void)? = nil
  var onInspectThread: ((String) -> Void)? = nil
  var onOpenInInbox: ((String?) -> Void)? = nil

  @ObservedObject private var appearance = WorkspaceAppearanceStore.shared

  private var isResolved: Bool {
    guard let status = card.resolvedStatus?.trimmingCharacters(in: .whitespacesAndNewlines),
          !status.isEmpty else { return false }
    return true
  }

  private var resolvedLabel: String {
    switch card.resolvedStatus?.lowercased() {
    case "answered": return "Answered in Inbox"
    case "dismissed": return "Dismissed"
    case "merged": return "Merged"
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
    if isResolved { return appearance.muted }
    switch card.kind {
    case "approval", "secret_request": return appearance.caution
    default: return appearance.accent
    }
  }

  var body: some View {
    HStack(alignment: .center, spacing: 10) {
      Image(systemName: kindIcon)
        .font(.system(size: compact ? 11.5 : 13, weight: .semibold))
        .foregroundStyle(kindColor)

      VStack(alignment: .leading, spacing: 2) {
        Text(card.title)
          .font(.system(size: compact ? 11.5 : 12.5, weight: .semibold))
          .foregroundStyle(isResolved ? appearance.muted : appearance.ink)
          .lineLimit(2)
          .fixedSize(horizontal: false, vertical: true)
        if isResolved {
          Text(resolvedLabel)
            .font(.system(size: 10.5))
            .foregroundStyle(appearance.muted)
        } else if let summary = card.summary?.trimmingCharacters(in: .whitespacesAndNewlines), !summary.isEmpty {
          Text(summary)
            .font(.system(size: 11))
            .foregroundStyle(appearance.muted)
            .lineLimit(1)
        }
      }

      Spacer(minLength: 8)

      if !isResolved {
        if card.kind == "secret_request", let onSendSecret {
          Button {
            onSendSecret(card.targetThreadKey, card.envName)
          } label: {
            Label("Enter", systemImage: "key.fill")
              .font(.system(size: 11, weight: .semibold))
          }
          .buttonStyle(.bordered)
          .tint(appearance.caution)
        } else {
          Button {
            if let onOpenInInbox {
              onOpenInInbox(card.questionId)
            } else if let tk = card.targetThreadKey, !tk.isEmpty, let onInspectThread {
              onInspectThread(tk)
            }
          } label: {
            HStack(spacing: 3) {
              Text("Open in Inbox")
              Image(systemName: "chevron.right")
                .font(.system(size: 9, weight: .semibold))
            }
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(appearance.accent)
            .padding(.horizontal, 9)
            .padding(.vertical, 4)
            .background(appearance.accent.opacity(0.12), in: Capsule())
          }
          .buttonStyle(.plain)
          .accessibilityIdentifier("inline-decision-open-inbox-\(card.id)")
        }
      }
    }
    .padding(.horizontal, compact ? 10 : 12)
    .padding(.vertical, compact ? 8 : 9)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(appearance.surface, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 9, style: .continuous)
        .strokeBorder(isResolved ? appearance.edge : kindColor.opacity(0.3), lineWidth: 0.75)
    )
  }
}
