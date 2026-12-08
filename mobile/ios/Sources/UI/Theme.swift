import SwiftUI

// Crisp matte obsidian dark tokens matching Mac Workbench / Paseo, with clean
// high-contrast light mode equivalents. The app and widget share these tokens.
public enum Theme {
    // MARK: - Colour

    // Screen background (matte obsidian in dark mode).
    public static let canvas = Color(light: 0xF5F6F8, dark: 0x0C0D10)
    // Primary surface: cards, sidebars, toolbars, composer.
    public static let surface = Color(light: 0xFFFFFF, dark: 0x121418)
    // Elevated fill: active tabs, subtle pills, input wells.
    public static let surfaceFill = Color(light: 0xECEEF2, dark: 0x1A1D23)
    // Primary text.
    public static let ink = Color(light: 0x111318, dark: 0xEDEFF2)
    // Secondary text, timestamps, metadata.
    public static let muted = Color(light: 0x646D7C, dark: 0x8B93A1)
    // Crisp emerald: live, connected, confirm, active accent.
    public static let live = Color(light: 0x169C68, dark: 0x3ECF8E)
    // Overdue, deny, blocked, unreachable.
    public static let alert = Color(light: 0xD9383A, dark: 0xF05D5E)
    // Hairline borders and separators.
    public static let edge = Color(light: 0xD8DDE6, dark: 0x22262E)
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
    public static let composerRadius: CGFloat = 18
    // Refined 13–14pt SF Symbol sizing for utility bars and rows.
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
