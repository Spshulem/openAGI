import SwiftUI

// Preferences remain on this device. Scaled metrics preserve the user's
// accessibility text size in addition to the in-app size adjustment.
enum AppAppearance: String, CaseIterable, Identifiable {
    case system, light, dark, pureBlack
    var id: String { rawValue }
    var title: String {
        switch self {
        case .system: "System"
        case .light: "Light"
        case .dark: "Dark"
        case .pureBlack: "Pure Black"
        }
    }
    var colorScheme: ColorScheme? {
        switch self {
        case .system: nil
        case .light: .light
        case .dark, .pureBlack: .dark
        }
    }
}

private struct ChatFontKey: EnvironmentKey {
    static let defaultValue = Font.body
}
// The chat text size in points (Dynamic Type applied), so headings, code,
// tables and line spacing scale from it.
private struct ChatFontSizeKey: EnvironmentKey {
    static let defaultValue: CGFloat = 15
}
private struct CanvasKey: EnvironmentKey {
    static let defaultValue = Color(uiColor: .systemBackground)
}
private struct ThemeSurfaceSchemaKey: EnvironmentKey {
    static let defaultValue = Theme.defaultSurfaceSchema
}
private struct ThemeAccentPaletteKey: EnvironmentKey {
    static let defaultValue = Theme.defaultAccentPalette
}

extension EnvironmentValues {
    var chatFont: Font {
        get { self[ChatFontKey.self] }
        set { self[ChatFontKey.self] = newValue }
    }
    var chatFontSize: CGFloat {
        get { self[ChatFontSizeKey.self] }
        set { self[ChatFontSizeKey.self] = newValue }
    }
    var appCanvas: Color {
        get { self[CanvasKey.self] }
        set { self[CanvasKey.self] = newValue }
    }
    var themeSurfaceSchema: ThemeSurfaceSchema {
        get { self[ThemeSurfaceSchemaKey.self] }
        set { self[ThemeSurfaceSchemaKey.self] = newValue }
    }
    var themeAccentPalette: ThemeAccentPalette {
        get { self[ThemeAccentPaletteKey.self] }
        set { self[ThemeAccentPaletteKey.self] = newValue }
    }
}

// One source for the defaults, used by first launch and by "Use defaults".
enum AppearanceDefaults {
    static let interfaceSize = 15.0
    // Compact chat (15pt); a size the owner chose is kept.
    static let chatSize = 15.0
    static let surfaceSchema = Theme.defaultSurfaceSchema
    static let accentPalette = Theme.defaultAccentPalette
}

struct AppAppearanceModifier: ViewModifier {
    @AppStorage("appearance.theme") private var theme = AppAppearance.system
    @AppStorage(Theme.surfaceSchemaKey) private var surfaceSchemaRaw = Theme.defaultSurfaceSchema.rawValue
    @AppStorage(Theme.accentPaletteKey) private var accentPaletteRaw = Theme.defaultAccentPalette.rawValue
    @AppStorage("appearance.interfaceSize") private var interfaceSize = AppearanceDefaults.interfaceSize
    @AppStorage("appearance.chatSize") private var chatSize = AppearanceDefaults.chatSize
    @ScaledMetric(relativeTo: .body) private var textScale = 1.0
    @Environment(\.colorScheme) private var systemScheme

    func body(content: Content) -> some View {
        let surfaceSchema = ThemeSurfaceSchema(rawValue: surfaceSchemaRaw) ?? Theme.defaultSurfaceSchema
        let accentPalette = ThemeAccentPalette(rawValue: accentPaletteRaw) ?? Theme.defaultAccentPalette
        let effectiveColorScheme: ColorScheme? = surfaceSchema.isLightSurface ? .light : theme.colorScheme
        let dark = (effectiveColorScheme ?? systemScheme) == .dark
        let canvas = dark ? (theme == .pureBlack ? Color.black : surfaceSchema.canvasColor) : surfaceSchema.canvasColor
        content
            .preferredColorScheme(effectiveColorScheme)
            .tint(accentPalette.color)
            .environment(\.appCanvas, canvas)
            .environment(\.themeSurfaceSchema, surfaceSchema)
            .environment(\.themeAccentPalette, accentPalette)
            .environment(\.chatFont, .system(size: min(24, max(14, chatSize)) * textScale))
            .environment(\.chatFontSize, min(24, max(14, chatSize)) * textScale)
            .font(.system(size: min(20, max(14, interfaceSize)) * textScale))
    }
}

struct AppearanceView: View {
    @AppStorage("appearance.theme") private var theme = AppAppearance.system
    @AppStorage(Theme.surfaceSchemaKey) private var surfaceSchemaRaw = Theme.defaultSurfaceSchema.rawValue
    @AppStorage(Theme.accentPaletteKey) private var accentPaletteRaw = Theme.defaultAccentPalette.rawValue
    @AppStorage("appearance.interfaceSize") private var interfaceSize = AppearanceDefaults.interfaceSize
    @AppStorage("appearance.chatSize") private var chatSize = AppearanceDefaults.chatSize
    @Environment(\.chatFont) private var chatFont
    @Environment(\.appCanvas) private var canvas

    private var selectedSurface: ThemeSurfaceSchema {
        ThemeSurfaceSchema(rawValue: surfaceSchemaRaw) ?? Theme.defaultSurfaceSchema
    }

    private var selectedAccent: ThemeAccentPalette {
        ThemeAccentPalette(rawValue: accentPaletteRaw) ?? Theme.defaultAccentPalette
    }

    var body: some View {
        Form {
            Section("Theme") {
                Picker("Appearance", selection: $theme) {
                    ForEach(AppAppearance.allCases) { choice in
                        Text(choice.title).tag(choice)
                    }
                }
                .accessibilityIdentifier("appearance-theme")
            }

            Section {
                ForEach(ThemeSurfaceSchema.allCases) { schema in
                    let isSelected = selectedSurface == schema
                    Button {
                        surfaceSchemaRaw = schema.rawValue
                        if schema.isLightSurface {
                            theme = .light
                        } else if theme == .light {
                            theme = .dark
                        }
                    } label: {
                        HStack(spacing: 12) {
                            surfaceSwatch(schema)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(schema.title)
                                    .font(.subheadline.weight(isSelected ? .semibold : .regular))
                                    .foregroundStyle(Theme.ink)
                                Text(schema.subtitle)
                                    .font(.caption)
                                    .foregroundStyle(Theme.muted)
                                    .lineLimit(1)
                            }
                            Spacer(minLength: 8)
                            if isSelected {
                                Image(systemName: "checkmark")
                                    .font(.system(size: Theme.compactIconSize, weight: .semibold))
                                    .foregroundStyle(selectedAccent.color)
                            }
                        }
                        .padding(.vertical, 2)
                        .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("appearance-surface-\(schema.rawValue)")
                }
            } header: {
                Text("Surface")
            } footer: {
                Text("Choose Pure OLED (#000000), Pure White (#FFFFFF), or Obsidian, Graphite, and Midnight for the canvas, sidebar, and active rows.")
            }

            Section {
                ForEach(ThemeAccentPalette.allCases) { palette in
                    let isSelected = selectedAccent == palette
                    Button {
                        accentPaletteRaw = palette.rawValue
                    } label: {
                        HStack(spacing: 12) {
                            Circle()
                                .fill(palette.swatchColor)
                                .frame(width: 18, height: 18)
                                .overlay(
                                    Circle()
                                        .strokeBorder(Color.white.opacity(0.22), lineWidth: 1)
                                )
                            Text(palette.title)
                                .font(.subheadline.weight(isSelected ? .semibold : .regular))
                                .foregroundStyle(Theme.ink)
                            Spacer(minLength: 8)
                            if isSelected {
                                Image(systemName: "checkmark")
                                    .font(.system(size: Theme.compactIconSize, weight: .semibold))
                                    .foregroundStyle(selectedAccent.color)
                            }
                        }
                        .padding(.vertical, 2)
                        .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("appearance-accent-\(palette.rawValue)")
                }
            } header: {
                Text("Accent")
            } footer: {
                Text("Accent highlights live indicators, focus states, and primary actions.")
            }

            Section {
                Stepper("Interface: \(Int(interfaceSize)) pt", value: $interfaceSize, in: 14...20)
                Stepper("Chat: \(Int(chatSize)) pt", value: $chatSize, in: 14...24)
            } header: { Text("Text size") } footer: {
                Text("Interface size adjusts controls and labels. Chat size adjusts messages. Both scale with your iPhone’s accessibility text settings.")
            }

            Section("Preview") {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 8) {
                        Circle()
                            .fill(selectedAccent.color)
                            .frame(width: 6, height: 6)
                        Text("iOS Native App")
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(Theme.ink)
                        Spacer()
                        Text("2m")
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(Theme.muted)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .background(selectedSurface.surfaceActiveColor, in: RoundedRectangle(cornerRadius: Theme.sidebarRowRadius, style: .continuous))

                    HStack(spacing: 8) {
                        Text("#")
                            .font(.system(size: 12, weight: .regular, design: .monospaced))
                            .foregroundStyle(Theme.muted)
                            .frame(width: 14)
                        Text("openAGI")
                            .font(.subheadline)
                            .foregroundStyle(Theme.ink.opacity(0.85))
                        Spacer()
                        Text("3")
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(Theme.muted)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)

                    Text("Your next task is ready whenever you are.")
                        .font(chatFont)
                        .foregroundStyle(Theme.ink)
                        .padding(.top, 4)

                    HStack(spacing: 6) {
                        Image(systemName: "checkmark.circle")
                            .font(.system(size: Theme.iconSize, weight: .regular))
                            .foregroundStyle(selectedAccent.color)
                        Text("Connected · \(selectedSurface.title) · \(selectedAccent.title)")
                            .font(.caption)
                            .foregroundStyle(Theme.muted)
                    }
                }
                .padding(10)
                .background(selectedSurface.canvasColor, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                        .strokeBorder(selectedSurface.edgeColor, lineWidth: Theme.hairlineWidth)
                )
                .listRowInsets(EdgeInsets(top: 6, leading: 8, bottom: 6, trailing: 8))
            }

            Section {
                Button("Use defaults") {
                    theme = .system
                    surfaceSchemaRaw = AppearanceDefaults.surfaceSchema.rawValue
                    accentPaletteRaw = AppearanceDefaults.accentPalette.rawValue
                    interfaceSize = AppearanceDefaults.interfaceSize
                    chatSize = AppearanceDefaults.chatSize
                }
                .accessibilityIdentifier("appearance-use-defaults")
            }
        }
        .scrollContentBackground(.hidden)
        .background(canvas)
        .navigationTitle("Appearance")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func surfaceSwatch(_ schema: ThemeSurfaceSchema) -> some View {
        ZStack(alignment: .bottomLeading) {
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .fill(schema.previewCanvasColor)
            VStack(alignment: .leading, spacing: 2) {
                RoundedRectangle(cornerRadius: 2, style: .continuous)
                    .fill(schema.previewActiveColor)
                    .frame(width: 18, height: 6)
                RoundedRectangle(cornerRadius: 2, style: .continuous)
                    .fill(schema.previewSurfaceColor)
                    .frame(width: 14, height: 5)
            }
            .padding(4)
        }
        .frame(width: 28, height: 24)
        .overlay(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .strokeBorder(schema.isLightSurface ? Color.black.opacity(0.18) : Color.white.opacity(0.16), lineWidth: 0.75)
        )
    }
}
