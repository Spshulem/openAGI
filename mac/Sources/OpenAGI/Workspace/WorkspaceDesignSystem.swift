import AppKit
import SwiftUI

/// Surface palette presets for the Pure OLED Focus & Pure White macOS workspace.
/// Supports Pure OLED Black (`#000000`), Pure White (`#FFFFFF`), Obsidian,
/// Graphite, and Midnight.
enum WorkspaceSurfaceScheme: String, CaseIterable, Identifiable, Equatable {
  case oled
  case pureWhite
  case obsidian
  case graphite
  case midnight

  var id: String { rawValue }

  var isLightSurface: Bool {
    self == .pureWhite
  }

  var displayName: String {
    switch self {
    case .oled: return "Pure OLED"
    case .pureWhite: return "Pure White"
    case .obsidian: return "Obsidian"
    case .graphite: return "Graphite"
    case .midnight: return "Midnight"
    }
  }

  var darkCanvasHex: UInt32 {
    switch self {
    case .oled: return 0x000000
    case .pureWhite: return 0xFFFFFF
    case .obsidian: return 0x0A0B0E
    case .graphite: return 0x111214
    case .midnight: return 0x070A12
    }
  }

  var darkSidebarHex: UInt32 {
    switch self {
    case .oled: return 0x000000
    case .pureWhite: return 0xFAFAFB
    case .obsidian: return 0x0D0E12
    case .graphite: return 0x151619
    case .midnight: return 0x0B101C
    }
  }

  var darkSurfaceHex: UInt32 {
    switch self {
    case .oled: return 0x080809
    case .pureWhite: return 0xF4F5F7
    case .obsidian: return 0x12141A
    case .graphite: return 0x1B1C20
    case .midnight: return 0x111727
    }
  }

  var darkSurfaceHoverHex: UInt32 {
    switch self {
    case .oled: return 0x101012
    case .pureWhite: return 0xECEEF1
    case .obsidian: return 0x181B23
    case .graphite: return 0x22242A
    case .midnight: return 0x161E32
    }
  }

  var darkSurfaceActiveHex: UInt32 {
    switch self {
    case .oled: return 0x161619
    case .pureWhite: return 0xE7E9EE
    case .obsidian: return 0x1F222D
    case .graphite: return 0x292B32
    case .midnight: return 0x1C263E
    }
  }

  var darkElevatedHex: UInt32 {
    switch self {
    case .oled: return 0x0A0A0C
    case .pureWhite: return 0xFFFFFF
    case .obsidian: return 0x15171F
    case .graphite: return 0x1E2025
    case .midnight: return 0x141B2D
    }
  }

  var darkEdgeAlpha: CGFloat {
    switch self {
    case .oled: return 0.055
    case .pureWhite: return 0.07
    case .obsidian, .graphite, .midnight: return 0.08
    }
  }

  var darkEdgeStrongAlpha: CGFloat {
    switch self {
    case .oled: return 0.11
    case .pureWhite: return 0.13
    case .obsidian, .graphite: return 0.14
    case .midnight: return 0.15
    }
  }

  var swatchColor: Color {
    Color(nsColor: NSColor(
      srgbRed: CGFloat((darkCanvasHex >> 16) & 0xFF) / 255.0,
      green: CGFloat((darkCanvasHex >> 8) & 0xFF) / 255.0,
      blue: CGFloat(darkCanvasHex & 0xFF) / 255.0,
      alpha: 1.0
    ))
  }
}

/// Top-level Light/Dark/System override for the macOS workspace window.
enum WorkspaceAppearanceMode: String, CaseIterable, Identifiable, Equatable {
  case system
  case dark
  case light

  var id: String { rawValue }

  var displayName: String {
    switch self {
    case .system: return "System"
    case .dark: return "Dark"
    case .light: return "Light"
    }
  }
}

/// Signal accent presets for active indicators, send controls, and focus rings.
enum WorkspaceAccentTheme: String, CaseIterable, Identifiable, Equatable {
  case emerald
  case mono
  case violet
  case ice
  case amber

  var id: String { rawValue }

  var displayName: String {
    switch self {
    case .emerald: return "Emerald"
    case .mono: return "Mono"
    case .violet: return "Violet"
    case .ice: return "Ice"
    case .amber: return "Amber"
    }
  }

  var darkHex: UInt32 {
    switch self {
    case .emerald: return 0x3ECF8E
    case .mono: return 0xEDEDEF
    case .violet: return 0x8B7CF6
    case .ice: return 0x60A5FA
    case .amber: return 0xF59E0B
    }
  }

  var lightHex: UInt32 {
    switch self {
    case .emerald: return 0x0E6F4E
    case .mono: return 0x18181B
    case .violet: return 0x6D5CE7
    case .ice: return 0x2563EB
    case .amber: return 0xB45309
    }
  }

  var swatchColor: Color {
    Color(nsColor: NSColor(
      srgbRed: CGFloat((darkHex >> 16) & 0xFF) / 255.0,
      green: CGFloat((darkHex >> 8) & 0xFF) / 255.0,
      blue: CGFloat(darkHex & 0xFF) / 255.0,
      alpha: 1.0
    ))
  }
}

/// Thread-safe snapshot of the shared appearance selection so static
/// `WorkspaceTheme.*` lookups stay consistent from any isolation domain.
private final class WorkspaceAppearanceSnapshot: @unchecked Sendable {
  static let shared = WorkspaceAppearanceSnapshot()
  private let lock = NSLock()
  private var surface: WorkspaceSurfaceScheme = .oled
  private var accent: WorkspaceAccentTheme = .emerald

  func update(surface: WorkspaceSurfaceScheme, accent: WorkspaceAccentTheme) {
    lock.lock()
    self.surface = surface
    self.accent = accent
    lock.unlock()
  }

  func current() -> (surface: WorkspaceSurfaceScheme, accent: WorkspaceAccentTheme) {
    lock.lock()
    let pair = (surface, accent)
    lock.unlock()
    return pair
  }
}

/// Persisted appearance store driving live surface & accent updates across the
/// macOS workspace window.
@MainActor
final class WorkspaceAppearanceStore: ObservableObject {
  static let surfaceDefaultsKey = "workspace.appearance.surfaceScheme"
  static let accentDefaultsKey = "workspace.appearance.accentTheme"
  static let modeDefaultsKey = "workspace.appearance.colorMode"

  static let shared = WorkspaceAppearanceStore(defaults: .standard, syncGlobal: true)

  private let defaults: UserDefaults
  private let syncGlobal: Bool

  @Published var colorMode: WorkspaceAppearanceMode {
    didSet {
      defaults.set(colorMode.rawValue, forKey: Self.modeDefaultsKey)
      if colorMode == .light && !surfaceScheme.isLightSurface {
        surfaceScheme = .pureWhite
      } else if colorMode == .dark && surfaceScheme.isLightSurface {
        surfaceScheme = .oled
      }
    }
  }

  @Published var surfaceScheme: WorkspaceSurfaceScheme {
    didSet {
      defaults.set(surfaceScheme.rawValue, forKey: Self.surfaceDefaultsKey)
      if syncGlobal {
        WorkspaceAppearanceSnapshot.shared.update(surface: surfaceScheme, accent: accentTheme)
      }
      if surfaceScheme.isLightSurface && colorMode != .light {
        colorMode = .light
      } else if !surfaceScheme.isLightSurface && colorMode == .light {
        colorMode = .dark
      }
    }
  }

  @Published var accentTheme: WorkspaceAccentTheme {
    didSet {
      defaults.set(accentTheme.rawValue, forKey: Self.accentDefaultsKey)
      if syncGlobal {
        WorkspaceAppearanceSnapshot.shared.update(surface: surfaceScheme, accent: accentTheme)
      }
    }
  }

  init(defaults: UserDefaults = .standard, syncGlobal: Bool = false) {
    self.defaults = defaults
    self.syncGlobal = syncGlobal
    let savedSurface = defaults.string(forKey: Self.surfaceDefaultsKey)
      .flatMap(WorkspaceSurfaceScheme.init(rawValue:)) ?? .oled
    let savedAccent = defaults.string(forKey: Self.accentDefaultsKey)
      .flatMap(WorkspaceAccentTheme.init(rawValue:)) ?? .emerald
    let savedMode = defaults.string(forKey: Self.modeDefaultsKey)
      .flatMap(WorkspaceAppearanceMode.init(rawValue:))
      ?? (savedSurface.isLightSurface ? .light : .system)
    self.colorMode = savedMode
    self.surfaceScheme = savedSurface
    self.accentTheme = savedAccent
    if syncGlobal {
      WorkspaceAppearanceSnapshot.shared.update(surface: savedSurface, accent: savedAccent)
    }
  }

  var resolvedColorScheme: ColorScheme? {
    if surfaceScheme.isLightSurface { return .light }
    switch colorMode {
    case .system: return nil
    case .dark: return .dark
    case .light: return .light
    }
  }

  var nsAppearance: NSAppearance? {
    switch resolvedColorScheme {
    case .light: return NSAppearance(named: .aqua)
    case .dark: return NSAppearance(named: .darkAqua)
    case nil: return nil
    }
  }

  func resetDefaults() {
    colorMode = .system
    surfaceScheme = .oled
    accentTheme = .emerald
  }

  var canvas: Color { WorkspaceTheme.canvas(for: surfaceScheme) }
  var sidebarBg: Color { WorkspaceTheme.sidebarBg(for: surfaceScheme) }
  var surface: Color { WorkspaceTheme.surface(for: surfaceScheme) }
  var surfaceHover: Color { WorkspaceTheme.surfaceHover(for: surfaceScheme) }
  var surfaceActive: Color { WorkspaceTheme.surfaceActive(for: surfaceScheme) }
  var surfaceFill: Color { surfaceActive }
  var elevated: Color { WorkspaceTheme.elevated(for: surfaceScheme) }
  var edge: Color { WorkspaceTheme.edge(for: surfaceScheme) }
  var edgeStrong: Color { WorkspaceTheme.edgeStrong(for: surfaceScheme) }

  var ink: Color { WorkspaceTheme.ink }
  var inkSecondary: Color { WorkspaceTheme.inkSecondary }
  var muted: Color { WorkspaceTheme.muted }
  var dim: Color { WorkspaceTheme.dim }

  var accent: Color { WorkspaceTheme.accent(for: accentTheme) }
  var live: Color { accent }
  var accentSoft: Color { accent.opacity(0.12) }
  var accentBorder: Color { accent.opacity(0.28) }
  var accentForeground: Color {
    Color.dynamic(light: 0xFFFFFF, dark: 0x050806)
  }

  var alert: Color { WorkspaceTheme.alert }
  var caution: Color { WorkspaceTheme.caution }

  var canvasNSColor: NSColor {
    if surfaceScheme.isLightSurface {
      return NSColor(srgbRed: 1.0, green: 1.0, blue: 1.0, alpha: 1.0)
    }
    let hex = surfaceScheme.darkCanvasHex
    return NSColor(name: nil) { appearance in
      let isDark = appearance.bestMatch(from: [.darkAqua, .vibrantDark, .aqua, .vibrantLight])
      let chosen = (isDark == .darkAqua || isDark == .vibrantDark) ? hex : 0xFFFFFF
      return NSColor(
        srgbRed: CGFloat((chosen >> 16) & 0xFF) / 255.0,
        green: CGFloat((chosen >> 8) & 0xFF) / 255.0,
        blue: CGFloat(chosen & 0xFF) / 255.0,
        alpha: 1.0
      )
    }
  }
}

/// Native macOS Pure OLED Focus design tokens with dynamic surface & accent
/// support, crisp 0.5pt hairlines, monochrome icons, and high-density type.
enum WorkspaceTheme {
  static var canvas: Color { canvas(for: WorkspaceAppearanceSnapshot.shared.current().surface) }
  static var sidebarBg: Color { sidebarBg(for: WorkspaceAppearanceSnapshot.shared.current().surface) }
  static var surface: Color { surface(for: WorkspaceAppearanceSnapshot.shared.current().surface) }
  static var surfaceHover: Color { surfaceHover(for: WorkspaceAppearanceSnapshot.shared.current().surface) }
  static var surfaceActive: Color { surfaceActive(for: WorkspaceAppearanceSnapshot.shared.current().surface) }
  static var surfaceFill: Color { surfaceActive }
  static var elevated: Color { elevated(for: WorkspaceAppearanceSnapshot.shared.current().surface) }
  static var edge: Color { edge(for: WorkspaceAppearanceSnapshot.shared.current().surface) }
  static var edgeStrong: Color { edgeStrong(for: WorkspaceAppearanceSnapshot.shared.current().surface) }

  static let ink = Color.dynamic(light: 0x0B0C0E, dark: 0xEDEDEF)
  static let inkSecondary = Color.dynamic(light: 0x4B5563, dark: 0xA1A1AA)
  static let muted = Color.dynamic(light: 0x6E737D, dark: 0x71717A)
  static let dim = Color.dynamic(light: 0x9CA3AF, dark: 0x46464F)

  static var live: Color { accent(for: WorkspaceAppearanceSnapshot.shared.current().accent) }
  static var accent: Color { live }
  static var accentSoft: Color { live.opacity(0.12) }
  static var accentBorder: Color { live.opacity(0.28) }
  static let accentForeground = Color.dynamic(light: 0xFFFFFF, dark: 0x050806)

  static let alert = Color.dynamic(light: 0xA32C22, dark: 0xE55B5B)
  static let caution = Color.dynamic(light: 0xB8620A, dark: 0xE5A040)

  static func canvas(for scheme: WorkspaceSurfaceScheme) -> Color {
    scheme.isLightSurface ? Color.dynamic(light: 0xFFFFFF, dark: 0xFFFFFF) : Color.dynamic(light: 0xFFFFFF, dark: scheme.darkCanvasHex)
  }

  static func sidebarBg(for scheme: WorkspaceSurfaceScheme) -> Color {
    scheme.isLightSurface ? Color.dynamic(light: 0xFAFAFB, dark: 0xFAFAFB) : Color.dynamic(light: 0xFAFAFB, dark: scheme.darkSidebarHex)
  }

  static func surface(for scheme: WorkspaceSurfaceScheme) -> Color {
    scheme.isLightSurface ? Color.dynamic(light: 0xF4F5F7, dark: 0xF4F5F7) : Color.dynamic(light: 0xF4F5F7, dark: scheme.darkSurfaceHex)
  }

  static func surfaceHover(for scheme: WorkspaceSurfaceScheme) -> Color {
    scheme.isLightSurface ? Color.dynamic(light: 0xECEEF1, dark: 0xECEEF1) : Color.dynamic(light: 0xECEEF1, dark: scheme.darkSurfaceHoverHex)
  }

  static func surfaceActive(for scheme: WorkspaceSurfaceScheme) -> Color {
    scheme.isLightSurface ? Color.dynamic(light: 0xE7E9EE, dark: 0xE7E9EE) : Color.dynamic(light: 0xE7E9EE, dark: scheme.darkSurfaceActiveHex)
  }

  static func elevated(for scheme: WorkspaceSurfaceScheme) -> Color {
    scheme.isLightSurface ? Color.dynamic(light: 0xFFFFFF, dark: 0xFFFFFF) : Color.dynamic(light: 0xFFFFFF, dark: scheme.darkElevatedHex)
  }

  static func edge(for scheme: WorkspaceSurfaceScheme) -> Color {
    if scheme.isLightSurface {
      return Color.dynamicAlpha(lightHex: 0x000000, lightAlpha: 0.07, darkHex: 0x000000, darkAlpha: 0.07)
    }
    return Color.dynamicAlpha(lightHex: 0x000000, lightAlpha: 0.07, darkHex: 0xFFFFFF, darkAlpha: scheme.darkEdgeAlpha)
  }

  static func edgeStrong(for scheme: WorkspaceSurfaceScheme) -> Color {
    if scheme.isLightSurface {
      return Color.dynamicAlpha(lightHex: 0x000000, lightAlpha: 0.13, darkHex: 0x000000, darkAlpha: 0.13)
    }
    return Color.dynamicAlpha(lightHex: 0x000000, lightAlpha: 0.13, darkHex: 0xFFFFFF, darkAlpha: scheme.darkEdgeStrongAlpha)
  }

  static func accent(for theme: WorkspaceAccentTheme) -> Color {
    Color.dynamic(light: theme.lightHex, dark: theme.darkHex)
  }

  enum Spacing {
    static let x1: CGFloat = 4
    static let x2: CGFloat = 6
    static let x3: CGFloat = 10
    static let x4: CGFloat = 14
    static let x5: CGFloat = 18
    static let x6: CGFloat = 22
    static let x8: CGFloat = 28
  }

  static let cardRadius: CGFloat = 8
  static let groupRadius: CGFloat = 8
  static let pillRadius: CGFloat = 12
  static let bubbleRadius: CGFloat = 10

  enum Typography {
    static let screenTitle = Font.system(size: 19, weight: .bold)
    static let section = Font.system(size: 13.5, weight: .semibold)
    static let headline = Font.system(size: 13.5, weight: .semibold)
    static let body = Font.system(size: 13)
    static let chatBody = Font.system(size: 13.5)
    static let secondary = Font.system(size: 12)
    static let caption = Font.system(size: 11)
    static let dataMono = Font.system(size: 11, design: .monospaced)
  }
}

/// Compact Surface + Accent theme switcher rendered inside Appearance & Settings popovers.
struct WorkspaceAppearanceSwitcherView: View {
  @ObservedObject var store: WorkspaceAppearanceStore = .shared

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      VStack(alignment: .leading, spacing: 6) {
        Text("Mode")
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(store.muted)
        HStack(spacing: 4) {
          ForEach(WorkspaceAppearanceMode.allCases) { mode in
            let selected = store.colorMode == mode
            Button {
              store.colorMode = mode
            } label: {
              Text(mode.displayName)
                .font(.system(size: 11, weight: selected ? .semibold : .medium))
                .foregroundStyle(selected ? store.ink : store.inkSecondary)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 5)
                .background(
                  selected ? store.surfaceActive : store.surface,
                  in: RoundedRectangle(cornerRadius: 6, style: .continuous)
                )
                .overlay(
                  RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .strokeBorder(selected ? store.accent.opacity(0.55) : store.edge, lineWidth: selected ? 1 : 0.5)
                )
                .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            }
            .buttonStyle(.plain)
          }
        }
      }

      VStack(alignment: .leading, spacing: 6) {
        Text("Surface")
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(store.muted)
        LazyVGrid(columns: [GridItem(.flexible(), spacing: 6), GridItem(.flexible(), spacing: 6)], spacing: 6) {
          ForEach(WorkspaceSurfaceScheme.allCases) { scheme in
            let selected = store.surfaceScheme == scheme
            Button {
              store.surfaceScheme = scheme
            } label: {
              HStack(spacing: 6) {
                Circle()
                  .fill(scheme.swatchColor)
                  .frame(width: 10, height: 10)
                  .overlay(Circle().strokeBorder(scheme.isLightSurface ? Color.black.opacity(0.24) : Color.white.opacity(0.24), lineWidth: 0.75))
                Text(scheme.displayName)
                  .font(.system(size: 11.5, weight: selected ? .semibold : .medium))
                  .foregroundStyle(selected ? store.ink : store.inkSecondary)
                  .lineLimit(1)
                Spacer(minLength: 0)
              }
              .padding(.horizontal, 8)
              .padding(.vertical, 6)
              .background(
                selected ? store.surfaceActive : store.surface,
                in: RoundedRectangle(cornerRadius: 7, style: .continuous)
              )
              .overlay(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                  .strokeBorder(selected ? store.accent.opacity(0.55) : store.edge, lineWidth: selected ? 1 : 0.5)
              )
              .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
            }
            .buttonStyle(.plain)
          }
        }
      }

      VStack(alignment: .leading, spacing: 6) {
        HStack {
          Text("Accent")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(store.muted)
          Spacer()
          Text(store.accentTheme.displayName)
            .font(.system(size: 11))
            .foregroundStyle(store.inkSecondary)
        }
        HStack(spacing: 8) {
          ForEach(WorkspaceAccentTheme.allCases) { theme in
            let selected = store.accentTheme == theme
            let swatchFill = store.surfaceScheme.isLightSurface
              ? Color(nsColor: NSColor(
                srgbRed: CGFloat((theme.lightHex >> 16) & 0xFF) / 255.0,
                green: CGFloat((theme.lightHex >> 8) & 0xFF) / 255.0,
                blue: CGFloat(theme.lightHex & 0xFF) / 255.0,
                alpha: 1.0
              ))
              : theme.swatchColor
            Button {
              store.accentTheme = theme
            } label: {
              ZStack {
                Circle()
                  .fill(swatchFill)
                  .frame(width: 20, height: 20)
                  .overlay(
                    Circle()
                      .strokeBorder(
                        selected ? store.ink : store.edgeStrong,
                        lineWidth: selected ? 1.8 : 0.75
                      )
                  )
                if selected {
                  Image(systemName: "checkmark")
                    .font(.system(size: 9, weight: .bold))
                    .foregroundStyle(store.surfaceScheme.isLightSurface ? Color.white : Color(nsColor: NSColor(srgbRed: 0.02, green: 0.03, blue: 0.02, alpha: 1)))
                }
              }
              .frame(width: 26, height: 26)
              .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .help(theme.displayName)
            .accessibilityLabel("\(theme.displayName) accent")
          }
          Spacer(minLength: 0)
        }
      }

      HStack {
        Spacer()
        Button("Reset to Pure OLED") {
          store.resetDefaults()
        }
        .buttonStyle(.plain)
        .font(.system(size: 11))
        .foregroundStyle(store.muted)
      }
    }
  }
}

/// Bounded in-memory thumbnail cache so scrolling chats with image previews
/// does not repeatedly decode or retain unbounded Retina NSImage bitmaps.
final class WorkspaceThumbnailCache {
  static let shared = WorkspaceThumbnailCache()
  private let cache: NSCache<NSString, NSImage> = {
    let c = NSCache<NSString, NSImage>()
    c.countLimit = 80
    c.totalCostLimit = 8 * 1024 * 1024 // 8 MB ceiling
    return c
  }()

  func image(for data: Data, key: String) -> NSImage? {
    let nsKey = key as NSString
    if let existing = cache.object(forKey: nsKey) {
      return existing
    }
    guard let decoded = NSImage(data: data) else { return nil }
    cache.setObject(decoded, forKey: nsKey, cost: max(1, data.count * 4))
    return decoded
  }
}

private extension Color {
  static func dynamic(light: UInt32, dark: UInt32) -> Color {
    dynamicAlpha(lightHex: light, lightAlpha: 1.0, darkHex: dark, darkAlpha: 1.0)
  }

  static func dynamicAlpha(lightHex: UInt32, lightAlpha: CGFloat, darkHex: UInt32, darkAlpha: CGFloat) -> Color {
    Color(nsColor: NSColor(name: nil) { appearance in
      let isDark = appearance.bestMatch(from: [.darkAqua, .vibrantDark, .aqua, .vibrantLight])
      let darkMode = (isDark == .darkAqua || isDark == .vibrantDark)
      let hex = darkMode ? darkHex : lightHex
      let alpha = darkMode ? darkAlpha : lightAlpha
      return NSColor(
        srgbRed: CGFloat((hex >> 16) & 0xFF) / 255.0,
        green: CGFloat((hex >> 8) & 0xFF) / 255.0,
        blue: CGFloat(hex & 0xFF) / 255.0,
        alpha: alpha
      )
    })
  }
}

extension View {
  @ViewBuilder
  func workspaceGlassCapsule(cornerRadius: CGFloat = WorkspaceTheme.pillRadius, focused: Bool = false) -> some View {
    let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
    self
      .background(WorkspaceTheme.elevated, in: shape)
      .overlay(
        shape.strokeBorder(
          focused ? WorkspaceTheme.accent.opacity(0.65) : WorkspaceTheme.edgeStrong,
          lineWidth: focused ? 1 : 0.75
        )
      )
  }

  func workspaceCardSurface(cornerRadius: CGFloat = WorkspaceTheme.cardRadius) -> some View {
    let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
    return self
      .background(WorkspaceTheme.surface, in: shape)
      .overlay(shape.strokeBorder(WorkspaceTheme.edge, lineWidth: 0.5))
  }
}

struct WorkspaceActionButton<Label: View>: View {
  var prominent: Bool = false
  var tintColor: Color? = nil
  var small: Bool = false
  let action: () -> Void
  @ViewBuilder let label: () -> Label

  var body: some View {
    if prominent {
      sizedButton
        .buttonStyle(.borderedProminent)
        .tint(tintColor ?? WorkspaceTheme.live)
    } else {
      sizedButton
        .buttonStyle(.bordered)
    }
  }

  @ViewBuilder
  private var sizedButton: some View {
    if small {
      Button(action: action, label: label).controlSize(.small)
    } else {
      Button(action: action, label: label)
    }
  }
}

struct WorkspaceRowGroup<Content: View>: View {
  @ViewBuilder let content: Content

  var body: some View {
    VStack(spacing: 0) { content }
      .workspaceCardSurface(cornerRadius: WorkspaceTheme.groupRadius)
  }
}

struct WorkspaceHairline: View {
  @ObservedObject private var appearance = WorkspaceAppearanceStore.shared
  var leadingInset: CGFloat = WorkspaceTheme.Spacing.x4

  var body: some View {
    appearance.edge
      .frame(height: 0.5)
      .padding(.leading, leadingInset)
  }
}

// MARK: - Native Markdown Rendering (Shared with mobile/ios DESIGN.md)

struct WorkspaceMarkdownBulletItem: Equatable, Hashable {
  let depth: Int
  let text: String
}

struct WorkspaceMarkdownNumberedItem: Equatable, Hashable {
  let number: Int
  let text: String
}

enum WorkspaceMarkdownBlock: Equatable, Hashable {
  case paragraph(String)
  case heading(level: Int, text: String)
  case bulletList([String])
  case nestedBulletList([WorkspaceMarkdownBulletItem])
  case numberedList([String])
  case orderedList([WorkspaceMarkdownNumberedItem])
  case blockquote(String)
  case thematicBreak
  case table(headers: [String], rows: [[String]])
  case codeBlock(language: String?, code: String)
  case image(InlineVisualItem)
  case mediaGallery([InlineVisualItem])
}

struct WorkspaceStatusCardRow: Equatable, Hashable {
  let label: String?
  let body: String
  let depth: Int
}

struct WorkspaceStatusCardSection: Equatable, Hashable {
  enum Tone: String, Equatable, Hashable {
    case blocked
    case needsReview
    case done
    case active
    case muted
  }

  let title: String
  let badgeLabel: String
  let tone: Tone
  let rows: [WorkspaceStatusCardRow]
}

enum WorkspaceMarkdownDisplayItem: Equatable, Hashable {
  case block(WorkspaceMarkdownBlock)
  case statusCard(WorkspaceStatusCardSection)
}

enum WorkspaceMarkdownSectionGrouper {
  private static let approvalCodeRegex = try? NSRegularExpression(
    pattern: #"\b(?:yes|no|approve|cancel|code)\s+(\d{1,6})\b"#,
    options: [.caseInsensitive]
  )

  private final class GroupedItemsBox: NSObject {
    let blocks: [WorkspaceMarkdownBlock]
    let items: [WorkspaceMarkdownDisplayItem]
    init(blocks: [WorkspaceMarkdownBlock], items: [WorkspaceMarkdownDisplayItem]) {
      self.blocks = blocks
      self.items = items
    }
  }

  private static let groupCache: NSCache<NSNumber, GroupedItemsBox> = {
    let c = NSCache<NSNumber, GroupedItemsBox>()
    c.countLimit = 1024
    return c
  }()

  /// Extracts approval codes already rendered inside decision cards so the
  /// standalone button stack below does not repeat per-code Approve/Cancel rows.
  static func coveredApprovalCodes(from cards: [SyncedDecisionCard]) -> Set<String> {
    var codes = Set<String>()
    let pattern = approvalCodeRegex
    func scan(_ text: String) {
      guard let pattern, !text.isEmpty else { return }
      let range = NSRange(text.startIndex..<text.endIndex, in: text)
      for match in pattern.matches(in: text, range: range) {
        if match.numberOfRanges >= 2, let r = Range(match.range(at: 1), in: text) {
          codes.insert(String(text[r]))
        }
      }
    }
    for card in cards {
      scan(card.title)
      scan(card.id)
      for opt in card.options {
        scan(opt.reply)
        scan(opt.label)
      }
    }
    return codes
  }

  static func group(_ blocks: [WorkspaceMarkdownBlock]) -> [WorkspaceMarkdownDisplayItem] {
    guard !blocks.isEmpty else { return [] }
    let key = NSNumber(value: blocks.hashValue)
    if let hit = groupCache.object(forKey: key), hit.blocks == blocks {
      return hit.items
    }
    let items = groupUncached(blocks)
    groupCache.setObject(GroupedItemsBox(blocks: blocks, items: items), forKey: key)
    return items
  }

  private static func groupUncached(_ blocks: [WorkspaceMarkdownBlock]) -> [WorkspaceMarkdownDisplayItem] {
    var result: [WorkspaceMarkdownDisplayItem] = []
    var statusCardCount = 0
    var ownerSectionLevel: Int?
    var i = 0
    while i < blocks.count {
      if case let .heading(level, _) = blocks[i], let boundary = ownerSectionLevel, level <= boundary {
        ownerSectionLevel = nil
      }
      if case .thematicBreak = blocks[i] { ownerSectionLevel = nil }
      if let title = sectionTitle(from: blocks[i]), title.localizedCaseInsensitiveContains("needs your call") {
        if case let .heading(level, _) = blocks[i] { ownerSectionLevel = level }
        else { ownerSectionLevel = Int.max }
      }
      if i + 1 < blocks.count,
         let title = sectionTitle(from: blocks[i]),
         let rows = structuredRows(from: blocks[i + 1]) {
        let (badgeLabel, tone) = classifyTone(title: title, rows: rows, ownerSection: ownerSectionLevel != nil)
        result.append(.statusCard(WorkspaceStatusCardSection(
          title: title,
          badgeLabel: badgeLabel,
          tone: tone,
          rows: rows
        )))
        statusCardCount += 1
        i += 2
        continue
      }
      result.append(.block(blocks[i]))
      i += 1
    }
    // Only upgrade to cards when a reply has 2+ structured sections so
    // single-topic messages stay lightweight plain Markdown.
    guard statusCardCount >= 2 else {
      return blocks.map { .block($0) }
    }
    return result
  }

  private static func sectionTitle(from block: WorkspaceMarkdownBlock) -> String? {
    switch block {
    case let .heading(_, text):
      let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
      return clean.isEmpty ? nil : clean
    case let .paragraph(raw):
      let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      guard trimmed.hasPrefix("**"), trimmed.hasSuffix("**"), trimmed.count > 4,
            !trimmed.contains("\n") else { return nil }
      let inner = String(trimmed.dropFirst(2).dropLast(2)).trimmingCharacters(in: .whitespacesAndNewlines)
      guard !inner.isEmpty, !inner.contains("**") else { return nil }
      return inner
    default:
      return nil
    }
  }

  private static func structuredRows(from block: WorkspaceMarkdownBlock) -> [WorkspaceStatusCardRow]? {
    let rawItems: [(depth: Int, text: String)]
    switch block {
    case let .bulletList(items):
      rawItems = items.map { (0, $0) }
    case let .nestedBulletList(items):
      rawItems = items.map { ($0.depth, $0.text) }
    default:
      return nil
    }
    var labeledCount = 0
    let rows: [WorkspaceStatusCardRow] = rawItems.map { entry in
      if let parsed = splitBoldLabel(entry.text) {
        labeledCount += 1
        return WorkspaceStatusCardRow(label: parsed.label, body: parsed.body, depth: entry.depth)
      }
      return WorkspaceStatusCardRow(label: nil, body: entry.text, depth: entry.depth)
    }
    return labeledCount >= 2 ? rows : nil
  }

  private static func splitBoldLabel(_ raw: String) -> (label: String, body: String)? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed.hasPrefix("**") else { return nil }
    let afterStart = trimmed.index(trimmed.startIndex, offsetBy: 2)
    guard let closeRange = trimmed.range(of: "**", range: afterStart..<trimmed.endIndex) else { return nil }
    var label = String(trimmed[afterStart..<closeRange.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
    var rest = String(trimmed[closeRange.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
    if label.hasSuffix(":") {
      label = String(label.dropLast()).trimmingCharacters(in: .whitespacesAndNewlines)
    } else if rest.hasPrefix(":") {
      rest = String(rest.dropFirst()).trimmingCharacters(in: .whitespacesAndNewlines)
    } else {
      return nil
    }
    guard !label.isEmpty, label.count <= 36, !rest.isEmpty else { return nil }
    return (label, rest)
  }

  private static func classifyTone(title: String, rows: [WorkspaceStatusCardRow], ownerSection: Bool) -> (String, WorkspaceStatusCardSection.Tone) {
    let lowerTitle = title.lowercased()
    let labels = rows.compactMap { $0.label?.lowercased() }
    let allText = rows.map { "\($0.label ?? "") \($0.body)".lowercased() }.joined(separator: " ")
    let asks = ["ask", "question", "open question", "owner question", "decision", "decision needed", "your decision",
                "owner decision", "needs you", "your call", "needs your call", "waiting on you"]
    if ownerSection || labels.contains(where: asks.contains)
        || allText.contains("waiting on you") || allText.contains("waiting for your")
        || allText.contains("needs your decision") || allText.contains("needs your approval") {
      return ("Needs you", .needsReview)
    }
    if ["ended", "paused", "stopped", "closed", "archived", "inactive", "skipped", "dismissed"].contains(where: lowerTitle.contains) {
      return ("Paused", .muted)
    }
    if ["not promoting", "on hold", "holding", "waiting", "pending"].contains(where: lowerTitle.contains) {
      return ("On hold", .needsReview)
    }
    if ["blocked", "failed", "error", "snag"].contains(where: lowerTitle.contains)
        || labels.contains(where: { $0 == "blocker" || $0 == "blocked" || $0 == "error" }) {
      return ("Blocked", .blocked)
    }
    if labels.contains("not done")
        || allText.contains("waiting for")
        || allText.contains("needs a reviewer")
        || allText.contains("needs approval")
        || allText.contains("nothing has been uploaded") {
      return ("Needs review", .needsReview)
    }
    if ["done", "merged", "shipped", "completed", "ready"].contains(where: lowerTitle.contains)
        || labels.contains(where: { $0 == "done" || $0 == "verified" || $0 == "shipped" }) {
      return ("Ready", .done)
    }
    return ("Active", .active)
  }
}

private final class ParsedMarkdownBox: NSObject {
  let blocks: [WorkspaceMarkdownBlock]
  init(_ blocks: [WorkspaceMarkdownBlock]) { self.blocks = blocks }
}

private final class ParsedInlineMarkdownBox: NSObject {
  let attributed: AttributedString
  init(_ attributed: AttributedString) { self.attributed = attributed }
}

enum WorkspaceMarkdownParser {
  private static let cache: NSCache<NSString, ParsedMarkdownBox> = {
    let c = NSCache<NSString, ParsedMarkdownBox>()
    c.countLimit = 1500
    c.totalCostLimit = 24 * 1024 * 1024
    return c
  }()

  static func parse(_ text: String) -> [WorkspaceMarkdownBlock] {
    if text.isEmpty { return [] }
    let cacheable = text.utf8.count <= 262_144
    let key = cacheable ? (text as NSString) : nil
    if let key, let cached = cache.object(forKey: key) {
      return cached.blocks
    }
    let blocks = parseUncached(text)
    if let key {
      cache.setObject(ParsedMarkdownBox(blocks), forKey: key, cost: max(1, text.utf8.count))
    }
    return blocks
  }

  private static func parseUncached(_ text: String) -> [WorkspaceMarkdownBlock] {
    var blocks: [WorkspaceMarkdownBlock] = []
    let lines = text.components(separatedBy: "\n")
    var paragraphLines: [String] = []
    var bulletItems: [WorkspaceMarkdownBulletItem] = []
    var numberedItems: [WorkspaceMarkdownNumberedItem] = []
    var pendingImages: [InlineVisualItem] = []
    var pendingListImages: [InlineVisualItem] = []

    func flushImages() {
      guard !pendingImages.isEmpty else { return }
      let paired = InlineVisualItem.pairConsecutive(pendingImages)
      if paired.count == 1 {
        blocks.append(.image(paired[0]))
      } else {
        blocks.append(.mediaGallery(paired))
      }
      pendingImages.removeAll()
    }

    func flushParagraph() {
      guard !paragraphLines.isEmpty else { return }
      let joined = paragraphLines.joined(separator: " ").trimmingCharacters(in: .whitespaces)
      if !joined.isEmpty { blocks.append(.paragraph(joined)) }
      paragraphLines.removeAll()
    }

    func flushList() {
      if !bulletItems.isEmpty {
        if bulletItems.contains(where: { $0.depth > 0 }) {
          blocks.append(.nestedBulletList(bulletItems))
        } else {
          blocks.append(.bulletList(bulletItems.map(\.text)))
        }
        bulletItems.removeAll()
      }
      if !numberedItems.isEmpty {
        let isSequentialOneBased = numberedItems.enumerated().allSatisfy { idx, item in item.number == idx + 1 }
        if isSequentialOneBased {
          blocks.append(.numberedList(numberedItems.map(\.text)))
        } else {
          blocks.append(.orderedList(numberedItems))
        }
        numberedItems.removeAll()
      }
      if !pendingListImages.isEmpty {
        pendingImages.append(contentsOf: pendingListImages)
        pendingListImages.removeAll()
        flushImages()
      }
    }

    var index = 0
    while index < lines.count {
      let rawLine = lines[index]
      let line = rawLine.trimmingCharacters(in: .whitespaces)

      if line.hasPrefix("```") {
        flushParagraph()
        flushList()
        flushImages()
        let language = String(line.dropFirst(3)).trimmingCharacters(in: .whitespaces)
        var codeLines: [String] = []
        index += 1
        while index < lines.count, !lines[index].trimmingCharacters(in: .whitespaces).hasPrefix("```") {
          codeLines.append(lines[index])
          index += 1
        }
        if index < lines.count { index += 1 }
        blocks.append(.codeBlock(language: language.isEmpty ? nil : language, code: codeLines.joined(separator: "\n")))
        continue
      }

      if let parsedTable = parseTable(from: lines, startIndex: index) {
        flushParagraph()
        flushList()
        flushImages()
        blocks.append(.table(headers: parsedTable.headers, rows: parsedTable.rows))
        index = parsedTable.nextIndex
        continue
      }

      if let heading = headingText(line) {
        flushParagraph()
        flushList()
        flushImages()
        blocks.append(.heading(level: heading.level, text: heading.text))
        index += 1
        continue
      }

      if isThematicBreak(line) {
        flushParagraph()
        flushList()
        flushImages()
        blocks.append(.thematicBreak)
        index += 1
        continue
      }

      if line.hasPrefix(">") {
        flushParagraph()
        flushList()
        flushImages()
        var quoteLines: [String] = []
        while index < lines.count {
          let trimmedQuote = lines[index].trimmingCharacters(in: .whitespaces)
          guard trimmedQuote.hasPrefix(">") else { break }
          var body = trimmedQuote.dropFirst()
          if body.first == " " { body = body.dropFirst() }
          quoteLines.append(String(body))
          index += 1
        }
        let joinedQuote = quoteLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        if !joinedQuote.isEmpty {
          blocks.append(.blockquote(joinedQuote))
        }
        continue
      }

      if let standaloneImages = parseStandaloneImageLine(line) {
        flushParagraph()
        flushList()
        pendingImages.append(contentsOf: standaloneImages)
        index += 1
        continue
      }

      if let item = bulletItem(from: rawLine) {
        flushParagraph()
        flushImages()
        if !numberedItems.isEmpty { flushList() }
        let extracted = extractInlineImages(from: item.text)
        if !extracted.images.isEmpty {
          if !extracted.cleanedText.isEmpty {
            bulletItems.append(WorkspaceMarkdownBulletItem(depth: item.depth, text: extracted.cleanedText))
          }
          pendingListImages.append(contentsOf: extracted.images)
        } else {
          bulletItems.append(item)
        }
        index += 1
        continue
      }

      if let item = numberedItem(line) {
        flushParagraph()
        flushImages()
        if !bulletItems.isEmpty { flushList() }
        let extracted = extractInlineImages(from: item.text)
        if !extracted.images.isEmpty {
          if !extracted.cleanedText.isEmpty {
            numberedItems.append(WorkspaceMarkdownNumberedItem(number: item.number, text: extracted.cleanedText))
          }
          pendingListImages.append(contentsOf: extracted.images)
        } else {
          numberedItems.append(WorkspaceMarkdownNumberedItem(number: item.number, text: item.text))
        }
        index += 1
        continue
      }

      if line.isEmpty {
        flushParagraph()
        let keepOrderedList = !numberedItems.isEmpty && nextNonEmptyLineIsNumberedItem(lines, after: index)
        if !keepOrderedList {
          flushList()
        }
        if !pendingImages.isEmpty && !nextNonEmptyLineIsImage(lines, after: index) {
          flushImages()
        }
        index += 1
        continue
      }

      flushList()
      flushImages()
      let extracted = extractInlineImages(from: line)
      if !extracted.images.isEmpty {
        if !extracted.cleanedText.isEmpty {
          paragraphLines.append(extracted.cleanedText)
        }
        flushParagraph()
        pendingImages.append(contentsOf: extracted.images)
      } else {
        paragraphLines.append(line)
      }
      index += 1
    }

    flushParagraph()
    flushList()
    flushImages()
    return blocks
  }

  private static let markdownImageRegex: NSRegularExpression? = try? NSRegularExpression(
    pattern: #"!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)"#
  )

  private static func isValidImageURL(_ raw: String) -> Bool {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return false }
    if trimmed.hasPrefix("/api/media/") { return true }
    guard let url = URL(string: trimmed),
          let scheme = url.scheme?.lowercased(),
          scheme == "https" || scheme == "http",
          url.host != nil else {
      return false
    }
    return true
  }

  private static func parseStandaloneImageLine(_ line: String) -> [InlineVisualItem]? {
    guard line.contains("!["), line.contains("](") else { return nil }
    let extracted = extractInlineImages(from: line)
    guard !extracted.images.isEmpty, extracted.cleanedText.isEmpty else { return nil }
    return extracted.images
  }

  private static func nextNonEmptyLineIsImage(_ lines: [String], after index: Int) -> Bool {
    var lookahead = index + 1
    while lookahead < lines.count {
      let trimmed = lines[lookahead].trimmingCharacters(in: .whitespaces)
      if trimmed.isEmpty {
        lookahead += 1
        continue
      }
      return parseStandaloneImageLine(trimmed) != nil
    }
    return false
  }

  private static func extractInlineImages(from text: String) -> (cleanedText: String, images: [InlineVisualItem]) {
    guard text.contains("!["), text.contains("]("), let regex = markdownImageRegex else {
      return (text, [])
    }
    let ns = text as NSString
    let matches = regex.matches(in: text, options: [], range: NSRange(location: 0, length: ns.length))
    guard !matches.isEmpty else { return (text, []) }

    var images: [InlineVisualItem] = []
    var rangesToRemove: [NSRange] = []
    for match in matches {
      let altRange = match.range(at: 1)
      let urlRange = match.range(at: 2)
      guard urlRange.location != NSNotFound else { continue }
      let rawURL = ns.substring(with: urlRange).trimmingCharacters(in: .whitespacesAndNewlines)
      guard isValidImageURL(rawURL) else { continue }
      let rawAlt = altRange.location != NSNotFound
        ? ns.substring(with: altRange).trimmingCharacters(in: .whitespacesAndNewlines)
        : ""
      let label: String? = rawAlt.isEmpty ? nil : rawAlt
      images.append(InlineVisualItem(url: rawURL, label: label))
      rangesToRemove.append(match.range(at: 0))
    }
    guard !images.isEmpty else { return (text, []) }

    let mutable = NSMutableString(string: text)
    for range in rangesToRemove.reversed() {
      mutable.replaceCharacters(in: range, with: " ")
    }
    let cleaned = (mutable as String)
      .replacingOccurrences(of: #"[ \t]{2,}"#, with: " ", options: .regularExpression)
      .trimmingCharacters(in: .whitespacesAndNewlines)
    return (cleaned, images)
  }

  /// Extracts all image URLs rendered inline in Markdown so structured `msg.media`
  /// attachments can avoid duplicating visuals already embedded in the body.
  static func extractImageURLs(from text: String) -> Set<String> {
    guard text.contains("!["), text.contains("](") else { return [] }
    var urls: Set<String> = []
    for block in parse(text) {
      switch block {
      case let .image(item):
        urls.insert(item.normalizedURLKey)
      case let .mediaGallery(items):
        for item in items {
          urls.insert(item.normalizedURLKey)
        }
      default:
        break
      }
    }
    return urls
  }

  private static func isThematicBreak(_ line: String) -> Bool {
    guard !line.isEmpty else { return false }
    let compact = line.filter { !$0.isWhitespace }
    guard compact.count >= 3, let marker = compact.first, marker == "-" || marker == "*" || marker == "_" else {
      return false
    }
    return compact.allSatisfy { $0 == marker }
  }

  private static func parseTable(from lines: [String], startIndex: Int) -> (headers: [String], rows: [[String]], nextIndex: Int)? {
    guard startIndex + 1 < lines.count else { return nil }
    let headerRaw = lines[startIndex].trimmingCharacters(in: .whitespaces)
    let sepRaw = lines[startIndex + 1].trimmingCharacters(in: .whitespaces)
    guard headerRaw.contains("|"), sepRaw.contains("|") else { return nil }
    let headers = parseTableCells(headerRaw)
    let separators = parseTableCells(sepRaw)
    guard !headers.isEmpty, headers.count == separators.count, separators.allSatisfy(isSeparatorCell) else {
      return nil
    }
    var rows: [[String]] = []
    var idx = startIndex + 2
    while idx < lines.count {
      let rowLine = lines[idx].trimmingCharacters(in: .whitespaces)
      guard !rowLine.isEmpty,
            rowLine.contains("|"),
            !rowLine.hasPrefix("```"),
            !isThematicBreak(rowLine),
            headingText(rowLine) == nil else {
        break
      }
      var cells = parseTableCells(rowLine)
      if cells.count < headers.count {
        cells.append(contentsOf: Array(repeating: "", count: headers.count - cells.count))
      } else if cells.count > headers.count {
        cells = Array(cells.prefix(headers.count))
      }
      rows.append(cells)
      idx += 1
    }
    return (headers, rows, idx)
  }

  private static func isSeparatorCell(_ cell: String) -> Bool {
    let trimmed = cell.trimmingCharacters(in: .whitespaces)
    guard !trimmed.isEmpty else { return false }
    var slice = trimmed[...]
    if slice.first == ":" { slice = slice.dropFirst() }
    if slice.last == ":" { slice = slice.dropLast() }
    return !slice.isEmpty && slice.allSatisfy { $0 == "-" }
  }

  private static func parseTableCells(_ raw: String) -> [String] {
    var content = raw.trimmingCharacters(in: .whitespaces)
    if content.hasPrefix("|") { content.removeFirst() }
    if content.hasSuffix("|"), !content.hasSuffix("\\|") { content.removeLast() }
    var cells: [String] = []
    var current = ""
    var escaped = false
    for ch in content {
      if escaped {
        if ch != "|" { current.append("\\") }
        current.append(ch)
        escaped = false
      } else if ch == "\\" {
        escaped = true
      } else if ch == "|" {
        cells.append(current.trimmingCharacters(in: .whitespaces))
        current.removeAll(keepingCapacity: true)
      } else {
        current.append(ch)
      }
    }
    if escaped { current.append("\\") }
    cells.append(current.trimmingCharacters(in: .whitespaces))
    return cells
  }

  private static func headingText(_ line: String) -> (level: Int, text: String)? {
    let hashes = line.prefix(while: { $0 == "#" }).count
    guard (1...6).contains(hashes) else { return nil }
    let rest = line.dropFirst(hashes)
    guard rest.first == " " else { return nil }
    let text = rest
      .trimmingCharacters(in: .whitespaces)
      .trimmingCharacters(in: CharacterSet(charactersIn: "#"))
      .trimmingCharacters(in: .whitespaces)
    return text.isEmpty ? nil : (hashes, text)
  }

  private static func bulletItem(from rawLine: String) -> WorkspaceMarkdownBulletItem? {
    var columns = 0
    var idx = rawLine.startIndex
    while idx < rawLine.endIndex {
      let ch = rawLine[idx]
      if ch == " " {
        columns += 1
        idx = rawLine.index(after: idx)
      } else if ch == "\t" {
        columns += 2
        idx = rawLine.index(after: idx)
      } else {
        break
      }
    }
    let trimmed = String(rawLine[idx...])
    guard let text = bulletItemText(trimmed) else { return nil }
    let depth = min(columns / 2, 4)
    return WorkspaceMarkdownBulletItem(depth: depth, text: text)
  }

  private static func bulletItemText(_ line: String) -> String? {
    for marker in ["- ", "* ", "+ "] where line.hasPrefix(marker) {
      return String(line.dropFirst(marker.count))
    }
    return nil
  }

  private static func nextNonEmptyLineIsNumberedItem(_ lines: [String], after index: Int) -> Bool {
    var lookahead = index + 1
    while lookahead < lines.count {
      let trimmed = lines[lookahead].trimmingCharacters(in: .whitespaces)
      if trimmed.isEmpty {
        lookahead += 1
        continue
      }
      return numberedItem(trimmed) != nil
    }
    return false
  }

  private static func numberedItem(_ line: String) -> (number: Int, text: String)? {
    guard let dot = line.firstIndex(of: ".") else { return nil }
    let prefix = line[line.startIndex..<dot]
    guard !prefix.isEmpty, prefix.allSatisfy(\.isNumber), let number = Int(prefix) else { return nil }
    let afterDot = line.index(after: dot)
    guard afterDot < line.endIndex, line[afterDot] == " " else { return nil }
    return (number: number, text: String(line[line.index(after: afterDot)...]))
  }

  private static let inlineOptions = AttributedString.MarkdownParsingOptions(
    interpretedSyntax: .inlineOnlyPreservingWhitespace
  )

  private static let inlineCache: NSCache<NSString, ParsedInlineMarkdownBox> = {
    let c = NSCache<NSString, ParsedInlineMarkdownBox>()
    c.countLimit = 4000
    c.totalCostLimit = 24 * 1024 * 1024
    return c
  }()

  private static let inlineCodeFont = Font.system(size: 12.5, design: .monospaced)
  private static let inlineCodeBackground = Color(nsColor: NSColor.labelColor.withAlphaComponent(0.13))

  static func inline(_ raw: String) -> AttributedString {
    if raw.isEmpty { return AttributedString() }
    let cacheable = raw.utf8.count <= 65_536
    let key = cacheable ? (raw as NSString) : nil
    if let key, let cached = inlineCache.object(forKey: key) {
      return cached.attributed
    }
    var parsed = (try? AttributedString(markdown: raw, options: inlineOptions)) ?? AttributedString(raw)
    let codeRanges = parsed.runs.compactMap { run in
      run.inlinePresentationIntent?.contains(.code) == true ? run.range : nil
    }
    for range in codeRanges {
      parsed[range].font = inlineCodeFont
      parsed[range].backgroundColor = inlineCodeBackground
      parsed[range].foregroundColor = WorkspaceTheme.ink
    }
    if let key {
      inlineCache.setObject(ParsedInlineMarkdownBox(parsed), forKey: key, cost: max(1, raw.utf8.count))
    }
    return parsed
  }
}

struct WorkspaceCodeBlockView: View {
  let language: String?
  let code: String
  @State private var copied = false

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 8) {
        Text((language?.isEmpty == false ? language! : "code").lowercased())
          .font(WorkspaceTheme.Typography.caption)
          .foregroundStyle(WorkspaceTheme.muted)
        Spacer()
        Button {
          NSPasteboard.general.clearContents()
          NSPasteboard.general.setString(code, forType: .string)
          copied = true
          Task { @MainActor in
            try? await Task.sleep(for: .seconds(1.5))
            copied = false
          }
        } label: {
          Label(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc")
            .font(WorkspaceTheme.Typography.caption)
        }
        .buttonStyle(.plain)
        .foregroundStyle(copied ? WorkspaceTheme.live : WorkspaceTheme.muted)
      }
      .padding(.horizontal, WorkspaceTheme.Spacing.x3)
      .padding(.vertical, 6)
      .background(WorkspaceTheme.edge.opacity(0.65))

      ScrollView(.horizontal, showsIndicators: false) {
        Text(code)
          .font(WorkspaceTheme.Typography.dataMono)
          .lineSpacing(2)
          .foregroundStyle(WorkspaceTheme.ink)
          .textSelection(.enabled)
          .padding(WorkspaceTheme.Spacing.x3)
      }
    }
    .background(WorkspaceTheme.surfaceFill)
    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 10, style: .continuous)
        .strokeBorder(WorkspaceTheme.edge, lineWidth: 0.5)
    )
    .contextMenu {
      Button {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(code, forType: .string)
      } label: {
        Label("Copy code", systemImage: "doc.on.doc")
      }
    }
  }
}

enum ResolvedMarkdownLink: Equatable {
  case openExternal(URL)
  case copyPath(String)
}

struct WorkspaceMarkdownContent: View, Equatable {
  let blocks: [WorkspaceMarkdownBlock]
  var bodyFont: Font = WorkspaceTheme.Typography.chatBody
  var textColor: Color = WorkspaceTheme.ink

  static func == (lhs: WorkspaceMarkdownContent, rhs: WorkspaceMarkdownContent) -> Bool {
    lhs.blocks == rhs.blocks && lhs.bodyFont == rhs.bodyFont && lhs.textColor == rhs.textColor
  }

  private static let allowedExternalSchemes: Set<String> = [
    "http", "https", "mailto", "conductor", "codex", "paseo", "openagi"
  ]

  private static let localFileExtensions: Set<String> = [
    "md", "txt", "json", "jsonl", "js", "mjs", "cjs", "ts", "tsx", "jsx",
    "swift", "py", "sh", "yaml", "yml", "toml", "patch", "diff", "log",
    "csv", "html", "css", "sql", "xml", "pdf", "png", "jpg", "jpeg", "webp", "gif"
  ]

  static func resolveLinkAction(
    _ url: URL,
    fileExists: (String) -> Bool = { FileManager.default.fileExists(atPath: $0) }
  ) -> ResolvedMarkdownLink {
    let raw = url.absoluteString.trimmingCharacters(in: .whitespacesAndNewlines)
    let scheme = url.scheme?.lowercased()

    if let scheme, allowedExternalSchemes.contains(scheme) {
      return .openExternal(url)
    }

    if scheme == "file" || raw.hasPrefix("/") || raw.hasPrefix("~/") {
      let rawPath = scheme == "file" ? url.path : raw
      let expanded = (rawPath as NSString).expandingTildeInPath
      if fileExists(expanded) {
        return .openExternal(URL(fileURLWithPath: expanded))
      }
      return .copyPath(rawPath)
    }

    // Scheme-less link: either a bare web domain (github.com/org/repo) or a relative repo path.
    if scheme == nil, !raw.isEmpty {
      let lower = raw.lowercased()
      let pathPart = lower.split(separator: "?", maxSplits: 1).first.map(String.init) ?? lower
      let ext = (pathPart as NSString).pathExtension
      let looksLikeFile = !ext.isEmpty && localFileExtensions.contains(ext)
      let domainPattern = #"^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}(?:[/:?#].*)?$"#
      if !looksLikeFile, raw.range(of: domainPattern, options: .regularExpression) != nil,
         let httpsURL = URL(string: "https://\(raw)") {
        return .openExternal(httpsURL)
      }
      return .copyPath(raw)
    }

    return .copyPath(raw)
  }

  static let sharedOpenURLAction = OpenURLAction { handleMarkdownLink($0) }

  private static func handleMarkdownLink(_ url: URL) -> OpenURLAction.Result {
    switch resolveLinkAction(url) {
    case let .openExternal(target):
      NSWorkspace.shared.open(target)
      return .handled
    case let .copyPath(path):
      NSPasteboard.general.clearContents()
      NSPasteboard.general.setString(path, forType: .string)
      return .handled
    }
  }

  var body: some View {
    let items = WorkspaceMarkdownSectionGrouper.group(blocks)
    VStack(alignment: .leading, spacing: 11) {
      ForEach(Array(items.enumerated()), id: \.offset) { _, item in
        switch item {
        case let .block(block):
          blockView(block)
        case let .statusCard(section):
          WorkspaceMarkdownStatusCardView(section: section, bodyFont: bodyFont, textColor: textColor)
        }
      }
    }
    .lineSpacing(4.5)
    .lineLimit(nil)
    .textSelection(.enabled)
    .environment(\.openURL, Self.sharedOpenURLAction)
  }

  @ViewBuilder
  private func blockView(_ block: WorkspaceMarkdownBlock) -> some View {
    switch block {
    case let .paragraph(raw):
      Text(WorkspaceMarkdownParser.inline(raw))
        .font(bodyFont)
        .foregroundStyle(textColor)
    case let .heading(level, raw):
      Text(WorkspaceMarkdownParser.inline(raw))
        .font(headingFont(for: level))
        .foregroundStyle(textColor)
        .padding(.top, 8)
    case let .bulletList(items):
      VStack(alignment: .leading, spacing: 6) {
        ForEach(Array(items.enumerated()), id: \.offset) { _, item in
          listRow(marker: "\u{2022}", raw: item)
        }
      }
    case let .nestedBulletList(items):
      VStack(alignment: .leading, spacing: 6) {
        ForEach(Array(items.enumerated()), id: \.offset) { _, item in
          listRow(marker: item.depth == 0 ? "\u{2022}" : "\u{25E6}", raw: item.text)
            .padding(.leading, CGFloat(item.depth * 18))
        }
      }
    case let .numberedList(items):
      VStack(alignment: .leading, spacing: 6) {
        ForEach(Array(items.enumerated()), id: \.offset) { index, item in
          listRow(marker: "\(index + 1).", raw: item)
        }
      }
    case let .orderedList(items):
      VStack(alignment: .leading, spacing: 6) {
        ForEach(Array(items.enumerated()), id: \.offset) { _, item in
          listRow(marker: "\(item.number).", raw: item.text)
        }
      }
    case let .blockquote(raw):
      HStack(alignment: .top, spacing: WorkspaceTheme.Spacing.x2) {
        RoundedRectangle(cornerRadius: 1.5, style: .continuous)
          .fill(WorkspaceTheme.live.opacity(0.6))
          .frame(width: 3)
        Text(WorkspaceMarkdownParser.inline(raw))
          .font(bodyFont)
          .foregroundStyle(textColor.opacity(0.9))
          .fixedSize(horizontal: false, vertical: true)
          .frame(maxWidth: .infinity, alignment: .leading)
      }
      .padding(.vertical, 2)
    case .thematicBreak:
      WorkspaceHairline(leadingInset: 0)
        .padding(.vertical, 4)
    case let .table(headers, rows):
      WorkspaceMarkdownTableView(headers: headers, rows: rows, bodyFont: bodyFont, textColor: textColor)
    case let .codeBlock(language, code):
      WorkspaceCodeBlockView(language: language, code: code)
    case let .image(item):
      InlineVisualGalleryView(items: [item])
    case let .mediaGallery(items):
      InlineVisualGalleryView(items: items)
    }
  }

  private func headingFont(for level: Int) -> Font {
    if level <= 2 {
      return Font.system(size: 16, weight: .semibold)
    } else if level == 3 {
      return Font.system(size: 14.5, weight: .semibold)
    }
    return bodyFont.weight(.semibold)
  }

  private func listRow(marker: String, raw: String) -> some View {
    HStack(alignment: .top, spacing: WorkspaceTheme.Spacing.x2) {
      Text(marker)
        .font(bodyFont)
        .foregroundStyle(WorkspaceTheme.muted)
      Text(WorkspaceMarkdownParser.inline(raw))
        .font(bodyFont)
        .foregroundStyle(textColor)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
    .fixedSize(horizontal: false, vertical: true)
  }
}

private struct WorkspaceMarkdownStatusCardView: View {
  let section: WorkspaceStatusCardSection
  let bodyFont: Font
  let textColor: Color

  private var toneColor: Color {
    switch section.tone {
    case .blocked: return WorkspaceTheme.alert
    case .needsReview: return .orange
    case .done: return .green
    case .active: return WorkspaceTheme.live
    case .muted: return .secondary
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(alignment: .center, spacing: 8) {
        Text(WorkspaceMarkdownParser.inline(section.title))
          .font(Font.system(size: 14, weight: .semibold))
          .foregroundStyle(textColor)
          .frame(maxWidth: .infinity, alignment: .leading)
        Text(section.badgeLabel)
          .font(Font.system(size: 11, weight: .semibold))
          .foregroundStyle(toneColor)
          .padding(.horizontal, 8)
          .padding(.vertical, 3)
          .background(toneColor.opacity(0.14), in: Capsule())
      }
      VStack(alignment: .leading, spacing: 6) {
        ForEach(Array(section.rows.enumerated()), id: \.offset) { _, row in
          HStack(alignment: .top, spacing: 8) {
            if let label = row.label {
              Text(label)
                .font(Font.system(size: 11.5, weight: .semibold))
                .foregroundStyle(labelColor(for: label))
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(labelColor(for: label).opacity(0.11), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                .fixedSize(horizontal: true, vertical: false)
            } else {
              Text("\u{2022}")
                .font(bodyFont)
                .foregroundStyle(WorkspaceTheme.muted)
            }
            Text(WorkspaceMarkdownParser.inline(row.body))
              .font(bodyFont)
              .foregroundStyle(textColor.opacity(0.95))
              .fixedSize(horizontal: false, vertical: true)
              .frame(maxWidth: .infinity, alignment: .leading)
          }
          .padding(.leading, CGFloat(row.depth * 14))
        }
      }
    }
    .padding(12)
    .background(Color.primary.opacity(0.035), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 10, style: .continuous)
        .strokeBorder(Color.primary.opacity(0.09), lineWidth: 1)
    )
  }

  private func labelColor(for label: String) -> Color {
    switch label.lowercased() {
    case "blocker", "blocked", "error": return WorkspaceTheme.alert
    case "not done", "decision", "needs you": return .orange
    case "done", "verified", "shipped": return .green
    default: return WorkspaceTheme.inkSecondary
    }
  }
}

private struct WorkspaceMarkdownTableView: View {
  let headers: [String]
  let rows: [[String]]
  let bodyFont: Font
  let textColor: Color

  var body: some View {
    ScrollView(.horizontal, showsIndicators: true) {
      Grid(alignment: .leading, horizontalSpacing: 0, verticalSpacing: 0) {
        GridRow {
          ForEach(Array(headers.enumerated()), id: \.offset) { colIndex, header in
            Text(WorkspaceMarkdownParser.inline(header))
              .font(bodyFont.weight(.semibold))
              .foregroundStyle(textColor)
              .padding(.horizontal, 10)
              .padding(.vertical, 7)
              .frame(maxWidth: .infinity, alignment: .leading)
              .overlay(alignment: .trailing) {
                if colIndex + 1 < headers.count {
                  Rectangle().fill(WorkspaceTheme.edge).frame(width: 0.5)
                }
              }
          }
        }
        .background(WorkspaceTheme.edge.opacity(0.45))

        ForEach(Array(rows.enumerated()), id: \.offset) { rowIndex, row in
          GridRow {
            ForEach(0..<headers.count, id: \.self) { colIndex in
              let cell = colIndex < row.count ? row[colIndex] : ""
              Text(WorkspaceMarkdownParser.inline(cell))
                .font(bodyFont)
                .foregroundStyle(textColor)
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .frame(maxWidth: .infinity, alignment: .leading)
                .overlay(alignment: .trailing) {
                  if colIndex + 1 < headers.count {
                    Rectangle().fill(WorkspaceTheme.edge).frame(width: 0.5)
                  }
                }
            }
          }
          .background(rowIndex.isMultiple(of: 2) ? Color.clear : WorkspaceTheme.edge.opacity(0.18))
          .overlay(alignment: .top) {
            Rectangle().fill(WorkspaceTheme.edge).frame(height: 0.5)
          }
        }
      }
      .background(WorkspaceTheme.surfaceFill)
      .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
      .overlay(
        RoundedRectangle(cornerRadius: 10, style: .continuous)
          .strokeBorder(WorkspaceTheme.edge, lineWidth: 0.5)
      )
    }
  }
}
