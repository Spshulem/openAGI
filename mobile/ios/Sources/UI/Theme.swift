import SwiftUI

// Customizable Surface schemas, defaulting to Variant 4 — Pure OLED Focus,
// with a dedicated crisp Pure White (#FFFFFF) light variant.
public enum ThemeSurfaceSchema: String, CaseIterable, Identifiable, Sendable {
    case pureOLED = "pure_oled"
    case pureWhite = "pure_white"
    case obsidian = "obsidian"
    case graphite = "graphite"
    case midnight = "midnight"

    public var id: String { rawValue }

    public var isLightSurface: Bool {
        self == .pureWhite
    }

    public var title: String {
        switch self {
        case .pureOLED: return "Pure OLED"
        case .pureWhite: return "Pure White"
        case .obsidian: return "Obsidian"
        case .graphite: return "Graphite"
        case .midnight: return "Midnight"
        }
    }

    public var subtitle: String {
        switch self {
        case .pureOLED: return "True black canvas with zero-chrome focus"
        case .pureWhite: return "Crisp pure-white canvas with high-contrast monochrome chrome"
        case .obsidian: return "Deep charcoal slate with subtle elevation"
        case .graphite: return "Soft neutral dark graphite"
        case .midnight: return "Cool indigo-tinted dark canvas"
        }
    }

    public var canvasDarkHex: UInt32 {
        switch self {
        case .pureOLED: return 0x000000
        case .pureWhite: return 0xFFFFFF
        case .obsidian: return 0x0A0B0E
        case .graphite: return 0x111214
        case .midnight: return 0x070A12
        }
    }

    public var sidebarDarkHex: UInt32 {
        switch self {
        case .pureOLED: return 0x000000
        case .pureWhite: return 0xFAFAFB
        case .obsidian: return 0x0D0E12
        case .graphite: return 0x151619
        case .midnight: return 0x0B101C
        }
    }

    public var surfaceDarkHex: UInt32 {
        switch self {
        case .pureOLED: return 0x080809
        case .pureWhite: return 0xF4F5F7
        case .obsidian: return 0x12141A
        case .graphite: return 0x1B1C20
        case .midnight: return 0x111727
        }
    }

    public var surfaceFillDarkHex: UInt32 {
        switch self {
        case .pureOLED: return 0x101012
        case .pureWhite: return 0xECEEF1
        case .obsidian: return 0x181B23
        case .graphite: return 0x22242A
        case .midnight: return 0x172035
        }
    }

    public var surfaceActiveDarkHex: UInt32 {
        switch self {
        case .pureOLED: return 0x161619
        case .pureWhite: return 0xE7E9EE
        case .obsidian: return 0x1F222D
        case .graphite: return 0x2A2D34
        case .midnight: return 0x1E2942
        }
    }

    public var edgeDarkWhiteAlpha: CGFloat {
        switch self {
        case .pureOLED: return 0.06
        case .pureWhite: return 0.07
        case .obsidian: return 0.08
        case .graphite: return 0.09
        case .midnight: return 0.085
        }
    }

    public var canvasColor: Color {
        isLightSurface ? Color(light: 0xFFFFFF, dark: 0xFFFFFF) : Color(light: 0xFFFFFF, dark: canvasDarkHex)
    }

    public var sidebarColor: Color {
        isLightSurface ? Color(light: 0xFAFAFB, dark: 0xFAFAFB) : Color(light: 0xFAFAFB, dark: sidebarDarkHex)
    }

    public var surfaceColor: Color {
        isLightSurface ? Color(light: 0xF4F5F7, dark: 0xF4F5F7) : Color(light: 0xF4F5F7, dark: surfaceDarkHex)
    }

    public var surfaceFillColor: Color {
        isLightSurface ? Color(light: 0xECEEF1, dark: 0xECEEF1) : Color(light: 0xECEEF1, dark: surfaceFillDarkHex)
    }

    public var surfaceActiveColor: Color {
        isLightSurface ? Color(light: 0xE7E9EE, dark: 0xE7E9EE) : Color(light: 0xE7E9EE, dark: surfaceActiveDarkHex)
    }

    public var edgeColor: Color {
        Color(uiColor: UIColor { trait in
            if isLightSurface || trait.userInterfaceStyle != .dark {
                return UIColor(white: 0, alpha: 0.07)
            }
            return UIColor(white: 1, alpha: edgeDarkWhiteAlpha)
        })
    }

    public var previewCanvasColor: Color { Color(uiColor: UIColor(hex: canvasDarkHex)) }
    public var previewSurfaceColor: Color { Color(uiColor: UIColor(hex: surfaceDarkHex)) }
    public var previewActiveColor: Color { Color(uiColor: UIColor(hex: surfaceActiveDarkHex)) }
}

// Customizable Accent palettes, defaulting to Emerald (#3ECF8E).
public enum ThemeAccentPalette: String, CaseIterable, Identifiable, Sendable {
    case emerald = "emerald"
    case monochrome = "monochrome"
    case violet = "violet"
    case ice = "ice"
    case amber = "amber"

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .emerald: return "Emerald"
        case .monochrome: return "Monochrome"
        case .violet: return "Violet"
        case .ice: return "Ice"
        case .amber: return "Amber"
        }
    }

    public var darkHex: UInt32 {
        switch self {
        case .emerald: return 0x3ECF8E
        case .monochrome: return 0xEDEDEF
        case .violet: return 0x8B7CF6
        case .ice: return 0x60A5FA
        case .amber: return 0xF59E0B
        }
    }

    public var lightHex: UInt32 {
        switch self {
        case .emerald: return 0x169C68
        case .monochrome: return 0x18181B
        case .violet: return 0x6D5CE7
        case .ice: return 0x2563EB
        case .amber: return 0xC97A12
        }
    }

    public var onAccentDarkHex: UInt32 {
        switch self {
        case .violet: return 0xFFFFFF
        case .emerald, .monochrome, .ice, .amber: return 0x050507
        }
    }

    public var onAccentLightHex: UInt32 {
        0xFFFFFF
    }

    public var color: Color {
        Color(light: lightHex, dark: darkHex)
    }

    public var onAccentColor: Color {
        Color(light: onAccentLightHex, dark: onAccentDarkHex)
    }

    public var swatchColor: Color {
        Color(uiColor: UIColor(hex: darkHex))
    }
}

// Pure OLED Focus tokens with customizable Surface and Accent schemas, plus
// high-contrast light mode equivalents. Shared by the app and widget.
public enum Theme {
    // MARK: - Schema Persistence

    public static let surfaceSchemaKey = "appearance.surfaceSchema"
    public static let accentPaletteKey = "appearance.accentPalette"
    public static let defaultSurfaceSchema: ThemeSurfaceSchema = .pureOLED
    public static let defaultAccentPalette: ThemeAccentPalette = .emerald

    public static func currentSurfaceSchema(in defaults: UserDefaults = .standard) -> ThemeSurfaceSchema {
        guard let raw = defaults.string(forKey: surfaceSchemaKey),
              let schema = ThemeSurfaceSchema(rawValue: raw) else {
            return defaultSurfaceSchema
        }
        return schema
    }

    public static func setSurfaceSchema(_ schema: ThemeSurfaceSchema, in defaults: UserDefaults = .standard) {
        defaults.set(schema.rawValue, forKey: surfaceSchemaKey)
    }

    public static func currentAccentPalette(in defaults: UserDefaults = .standard) -> ThemeAccentPalette {
        guard let raw = defaults.string(forKey: accentPaletteKey),
              let palette = ThemeAccentPalette(rawValue: raw) else {
            return defaultAccentPalette
        }
        return palette
    }

    public static func setAccentPalette(_ palette: ThemeAccentPalette, in defaults: UserDefaults = .standard) {
        defaults.set(palette.rawValue, forKey: accentPaletteKey)
    }

    public static func resetSchemas(in defaults: UserDefaults = .standard) {
        defaults.set(defaultSurfaceSchema.rawValue, forKey: surfaceSchemaKey)
        defaults.set(defaultAccentPalette.rawValue, forKey: accentPaletteKey)
    }

    public static var surfaceSchema: ThemeSurfaceSchema {
        get { currentSurfaceSchema() }
        set { setSurfaceSchema(newValue) }
    }

    public static var accentPalette: ThemeAccentPalette {
        get { currentAccentPalette() }
        set { setAccentPalette(newValue) }
    }

    // MARK: - Colour

    // Screen background (true #000000 OLED black in Pure OLED Focus default).
    public static var canvas: Color {
        Color(uiColor: UIColor { trait in
            trait.userInterfaceStyle == .dark
                ? UIColor(hex: Theme.currentSurfaceSchema().canvasDarkHex)
                : UIColor(hex: 0xF5F6F8)
        })
    }

    // Sidebar / Duo left rail background (flat #000000 in Pure OLED Focus default).
    public static var sidebar: Color {
        Color(uiColor: UIColor { trait in
            trait.userInterfaceStyle == .dark
                ? UIColor(hex: Theme.currentSurfaceSchema().sidebarDarkHex)
                : UIColor(hex: 0xF5F6F8)
        })
    }

    // Primary surface: cards, toolbars, composer (#080809 in Pure OLED Focus default).
    public static var surface: Color {
        Color(uiColor: UIColor { trait in
            trait.userInterfaceStyle == .dark
                ? UIColor(hex: Theme.currentSurfaceSchema().surfaceDarkHex)
                : UIColor(hex: 0xFFFFFF)
        })
    }

    // Elevated fill: subtle pills, input wells (#101012 in Pure OLED Focus default).
    public static var surfaceFill: Color {
        Color(uiColor: UIColor { trait in
            trait.userInterfaceStyle == .dark
                ? UIColor(hex: Theme.currentSurfaceSchema().surfaceFillDarkHex)
                : UIColor(hex: 0xECEEF2)
        })
    }

    // Active / selected single-row fill (#161619 in Pure OLED Focus default).
    public static var surfaceActive: Color {
        Color(uiColor: UIColor { trait in
            trait.userInterfaceStyle == .dark
                ? UIColor(hex: Theme.currentSurfaceSchema().surfaceActiveDarkHex)
                : UIColor(hex: 0xE4E7EE)
        })
    }

    // Primary text (#EDEDEF in dark mode).
    public static let ink = Color(light: 0x111318, dark: 0xEDEDEF)

    // Secondary text, timestamps, metadata, monochrome inactive icons (#71717A in dark mode).
    public static let muted = Color(light: 0x646D7C, dark: 0x71717A)

    // Live, connected, confirm, active accent (defaults to Emerald #3ECF8E).
    public static var live: Color {
        Color(uiColor: UIColor { trait in
            let palette = Theme.currentAccentPalette()
            return trait.userInterfaceStyle == .dark
                ? UIColor(hex: palette.darkHex)
                : UIColor(hex: palette.lightHex)
        })
    }

    // Alias for the active accent palette colour.
    public static var accent: Color { live }

    // High-contrast foreground colour when placed on top of a filled accent pill.
    public static var onAccent: Color {
        Color(uiColor: UIColor { trait in
            let palette = Theme.currentAccentPalette()
            return trait.userInterfaceStyle == .dark
                ? UIColor(hex: palette.onAccentDarkHex)
                : UIColor(hex: palette.onAccentLightHex)
        })
    }

    // Overdue, deny, blocked, unreachable.
    public static let alert = Color(light: 0xD9383A, dark: 0xF05D5E)

    // Hairline borders and separators (white @ 0.06 in Pure OLED Focus dark mode).
    public static var edge: Color {
        Color(uiColor: UIColor { trait in
            trait.userInterfaceStyle == .dark
                ? UIColor(white: 1, alpha: Theme.currentSurfaceSchema().edgeDarkWhiteAlpha)
                : UIColor(hex: 0xD8DDE6)
        })
    }

    // Attention / caution state.
    public static let caution = Color(light: 0xC97A12, dark: 0xF0A93E)

    // MARK: - Layout

    // 4pt/8pt spacing grid.
    public enum Spacing {
        public static let x1: CGFloat = 4
        public static let x2: CGFloat = 8
        public static let x3: CGFloat = 12
        public static let x4: CGFloat = 16
        public static let x5: CGFloat = 20
        public static let x6: CGFloat = 24
        public static let x8: CGFloat = 32
    }

    // Screen gutter.
    public static let gutter: CGFloat = 16
    // Tighter Workbench / Paseo corner radii.
    public static let rowGroupRadius: CGFloat = 10
    public static let cardRadius: CGFloat = 10
    public static let pillRadius: CGFloat = 8
    public static let sidebarRowRadius: CGFloat = 7
    public static let sidebarRowGap: CGFloat = 4
    public static let composerRadius: CGFloat = 18
    // Refined 13.5–14pt monochrome SF Symbol sizing for utility bars and rows.
    public static let iconSize: CGFloat = 13.5
    public static let compactIconSize: CGFloat = 13
    // Rows are at least this tall so a thumb can hit them comfortably.
    public static let rowMinHeight: CGFloat = 52
    // The completion control's tap target, inside that row.
    public static let completionControlSize: CGFloat = 44
    public static let hairlineWidth: CGFloat = 0.5

    // MARK: - Type

    // Semantic text styles scale with Dynamic Type, including accessibility sizes.
    public enum Typography {
        public static let screenTitle = Font.largeTitle.bold()
        public static let section = Font.title3.weight(.semibold)
        public static let body = Font.body
        public static let secondary = Font.subheadline
        public static let caption = Font.caption
        // Monospace is reserved for machine identifiers: host, pairing code, ids.
        public static let dataMono = Font.caption.monospaced()
        public static let codeEntryMono = Font.title2.monospaced()
    }

    // Tracking for the pairing code field specifically — DESIGN.md calls for
    // "tracked +2" on that one field only.
    public static let codeEntryTracking: CGFloat = 2
}

extension Color {
    // A dynamic colour built from a light/dark pair of 0xRRGGBB literals,
    // resolved at draw time via the trait collection — this is what makes
    // every Theme colour above respond to Dark Mode automatically, on both
    // the app and the widget.
    init(light: UInt32, dark: UInt32) {
        self.init(uiColor: UIColor(dynamicLight: light, dark: dark))
    }
}

private extension UIColor {
    convenience init(dynamicLight light: UInt32, dark: UInt32) {
        self.init { trait in
            trait.userInterfaceStyle == .dark ? .init(hex: dark) : .init(hex: light)
        }
    }

    convenience init(hex: UInt32) {
        let r = CGFloat((hex >> 16) & 0xFF) / 255
        let g = CGFloat((hex >> 8) & 0xFF) / 255
        let b = CGFloat(hex & 0xFF) / 255
        self.init(red: r, green: g, blue: b, alpha: 1)
    }
}
