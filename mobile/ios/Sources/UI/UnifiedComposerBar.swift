import SwiftUI

/// Shared native Liquid Glass pill chrome used across every chat/reply composer
/// in OpenAGI (Supervisor, Direct Agent, Coding Workspace, and Thread Reply).
struct UnifiedComposerPillModifier: ViewModifier {
    var focused: Bool
    var horizontalPadding: CGFloat
    var verticalPadding: CGFloat

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: Theme.composerRadius + 4, style: .continuous)
        let inner = content
            .padding(.horizontal, horizontalPadding)
            .padding(.vertical, verticalPadding)

        Group {
            if #available(iOS 26, *) {
                inner.glassEffect(.regular, in: shape)
            } else {
                inner
                    .background(Theme.surface, in: shape)
                    .overlay(
                        shape.strokeBorder(
                            focused ? Theme.live.opacity(0.6) : Theme.edge,
                            lineWidth: Theme.hairlineWidth
                        )
                    )
            }
        }
    }
}

extension View {
    func unifiedComposerPill(
        focused: Bool,
        horizontalPadding: CGFloat = 6,
        verticalPadding: CGFloat = 4
    ) -> some View {
        modifier(
            UnifiedComposerPillModifier(
                focused: focused,
                horizontalPadding: horizontalPadding,
                verticalPadding: verticalPadding
            )
        )
    }
}

/// Unified circular Send button matching the Supervisor composer geometry
/// (32pt visible circle inside a 44×44pt hit target).
struct UnifiedComposerSendButton: View {
    var canSend: Bool
    var isBusy: Bool = false
    var accessibilityLabel: String = "Send"
    var accessibilityIdentifier: String = "chat-send"
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            Group {
                if isBusy {
                    ProgressView()
                        .controlSize(.small)
                        .tint(Theme.muted)
                        .frame(width: 32, height: 32)
                        .background(Theme.muted.opacity(0.18), in: .circle)
                } else {
                    Image(systemName: "arrow.up")
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(canSend ? Color(uiColor: .systemBackground) : Theme.muted)
                        .frame(width: 32, height: 32)
                        .background(canSend ? Theme.ink : Theme.muted.opacity(0.2), in: .circle)
                }
            }
            .frame(width: 44, height: 44)
            .contentShape(.circle)
        }
        .buttonStyle(.plain)
        .disabled(!canSend || isBusy)
        .accessibilityLabel(accessibilityLabel)
        .accessibilityIdentifier(accessibilityIdentifier)
    }
}

/// Compact native configuration capsule for row 2 of `UnifiedComposerBar`
/// (e.g., `✨ Opus 5.6 · High`), opening a native sheet/popover for model,
/// effort, speed, and access settings.
struct ComposerSettingsPill: View {
    var icon: String = "sparkles"
    var title: String
    var detail: String? = nil
    var showBadgeDot: Bool = false
    var isLoading: Bool = false
    var accessibilityLabel: String = "Session settings"
    var accessibilityIdentifier: String = "composer-settings-pill"
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                if isLoading {
                    ProgressView()
                        .controlSize(.mini)
                } else {
                    Image(systemName: icon)
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(Theme.live)
                        .accessibilityHidden(true)
                }
                Text(title)
                    .fontWeight(.semibold)
                    .foregroundStyle(Theme.ink)
                    .lineLimit(1)
                    .fixedSize()
                if let detail, !detail.isEmpty {
                    Text(detail)
                        .foregroundStyle(Theme.muted)
                        .lineLimit(1)
                        .fixedSize()
                }
                if showBadgeDot {
                    Circle()
                        .fill(Theme.caution)
                        .frame(width: 6, height: 6)
                        .accessibilityHidden(true)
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
        .accessibilityLabel(accessibilityLabel)
        .accessibilityValue([title, detail].compactMap { $0 }.joined(separator: ", "))
        .accessibilityIdentifier(accessibilityIdentifier)
    }
}

/// Shared native Liquid Glass composer bar built on `ComposerLayout` so every
/// chat surface has identical padding, corner radius, 44pt targets, and send
/// button geometry.
///
/// Subview order passed to `ComposerLayout` is invariant:
///   0: leading (`+` or empty spacer),
///   1: expanding text field,
///   2: optional settings pill (only when `hasSettingsPill == true`),
///   rest: trailing controls (`mic`, optional `waveform`, `send`).
struct UnifiedComposerBar<Leading: View, Field: View, SettingsPill: View, Trailing: View>: View {
    var focused: Bool
    var compact: Bool = false
    var hasSettingsPill: Bool = false
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.layoutDirection) private var layoutDirection

    @ViewBuilder let leading: () -> Leading
    @ViewBuilder let field: () -> Field
    @ViewBuilder let settingsPill: () -> SettingsPill
    @ViewBuilder let trailing: () -> Trailing

    var body: some View {
        let layout = ComposerLayout(
            prefersSeparateControls: dynamicTypeSize.isAccessibilitySize,
            rightToLeft: layoutDirection == .rightToLeft,
            compact: compact,
            hasModelButton: hasSettingsPill
        )
        layout {
            leading()
                .frame(width: 44, height: 44)
            field()
            if hasSettingsPill {
                settingsPill()
            }
            trailing()
        }
        .unifiedComposerPill(
            focused: focused,
            horizontalPadding: hasSettingsPill ? 6 : 4,
            verticalPadding: hasSettingsPill ? 4 : 2
        )
        .padding(.horizontal, compact ? 8 : 12)
        .padding(.vertical, compact ? 4 : 8)
    }
}
