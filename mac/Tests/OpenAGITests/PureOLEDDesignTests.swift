import AppKit
import Foundation
import XCTest
@testable import OpenAGI

@MainActor
final class PureOLEDDesignTests: XCTestCase {

  // MARK: - 1. WorkspaceAppearanceStore defaults & persistence

  func testAppearanceStoreDefaultsToPureOLEDAndEmerald() {
    let suite = "pure-oled-defaults-\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suite)!
    defer { defaults.removePersistentDomain(forName: suite) }

    let store = WorkspaceAppearanceStore(defaults: defaults, syncGlobal: false)
    XCTAssertEqual(store.surfaceScheme, .oled)
    XCTAssertEqual(store.accentTheme, .emerald)
    XCTAssertEqual(store.surfaceScheme.darkCanvasHex, 0x000000)
    XCTAssertEqual(store.surfaceScheme.darkSidebarHex, 0x000000)
    XCTAssertEqual(store.surfaceScheme.darkSurfaceHex, 0x080809)
    XCTAssertEqual(store.surfaceScheme.darkSurfaceHoverHex, 0x101012)
    XCTAssertEqual(store.surfaceScheme.darkSurfaceActiveHex, 0x161619)
    XCTAssertEqual(store.surfaceScheme.darkEdgeAlpha, 0.055, accuracy: 0.0001)
    XCTAssertEqual(store.accentTheme.darkHex, 0x3ECF8E)
  }

  func testAppearanceStorePersistsAllFourSurfacesAndFiveAccents() {
    let suite = "pure-oled-persist-\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suite)!
    defer { defaults.removePersistentDomain(forName: suite) }

    XCTAssertEqual(WorkspaceSurfaceScheme.allCases, [.oled, .pureWhite, .obsidian, .graphite, .midnight])
    XCTAssertEqual(WorkspaceAccentTheme.allCases, [.emerald, .mono, .violet, .ice, .amber])
    XCTAssertTrue(WorkspaceSurfaceScheme.pureWhite.isLightSurface)
    XCTAssertFalse(WorkspaceSurfaceScheme.oled.isLightSurface)

    let store = WorkspaceAppearanceStore(defaults: defaults, syncGlobal: false)
    store.surfaceScheme = .pureWhite
    XCTAssertEqual(store.colorMode, .light)
    XCTAssertEqual(store.resolvedColorScheme, .light)
    store.surfaceScheme = .oled
    XCTAssertEqual(store.colorMode, .dark)
    XCTAssertEqual(store.resolvedColorScheme, .dark)
    store.resetDefaults()
    XCTAssertEqual(store.colorMode, .system)
    XCTAssertEqual(store.surfaceScheme, .oled)
    XCTAssertEqual(store.accentTheme, .emerald)

    for surface in WorkspaceSurfaceScheme.allCases {
      store.surfaceScheme = surface
      let reloaded = WorkspaceAppearanceStore(defaults: defaults, syncGlobal: false)
      XCTAssertEqual(reloaded.surfaceScheme, surface, "surface \(surface.rawValue) should persist")
    }

    for accent in WorkspaceAccentTheme.allCases {
      store.accentTheme = accent
      let reloaded = WorkspaceAppearanceStore(defaults: defaults, syncGlobal: false)
      XCTAssertEqual(reloaded.accentTheme, accent, "accent \(accent.rawValue) should persist")
    }

    // Verify expected palette hex values across all presets.
    XCTAssertEqual(WorkspaceSurfaceScheme.obsidian.darkCanvasHex, 0x0A0B0E)
    XCTAssertEqual(WorkspaceSurfaceScheme.obsidian.darkSidebarHex, 0x0D0E12)
    XCTAssertEqual(WorkspaceSurfaceScheme.graphite.darkCanvasHex, 0x111214)
    XCTAssertEqual(WorkspaceSurfaceScheme.graphite.darkSidebarHex, 0x151619)
    XCTAssertEqual(WorkspaceSurfaceScheme.midnight.darkCanvasHex, 0x070A12)
    XCTAssertEqual(WorkspaceSurfaceScheme.midnight.darkSidebarHex, 0x0B101C)

    XCTAssertEqual(WorkspaceAccentTheme.emerald.darkHex, 0x3ECF8E)
    XCTAssertEqual(WorkspaceAccentTheme.mono.darkHex, 0xEDEDEF)
    XCTAssertEqual(WorkspaceAccentTheme.violet.darkHex, 0x8B7CF6)
    XCTAssertEqual(WorkspaceAccentTheme.ice.darkHex, 0x60A5FA)
    XCTAssertEqual(WorkspaceAccentTheme.amber.darkHex, 0xF59E0B)
  }

  // MARK: - 2. FleetSearchKeyMonitor ⌘K detection (closed & open)

  func testCommandKDetectedWhenClosedAndTogglesWhenOpen() {
    XCTAssertTrue(FleetSearchKeyMonitor.isCommandK(modifiers: [.command], characters: "k"))
    XCTAssertTrue(FleetSearchKeyMonitor.isCommandK(modifiers: [.command], characters: "K"))
    XCTAssertFalse(FleetSearchKeyMonitor.isCommandK(modifiers: [.command, .shift], characters: "k"))
    XCTAssertFalse(FleetSearchKeyMonitor.isCommandK(modifiers: [.command, .option], characters: "k"))
    XCTAssertFalse(FleetSearchKeyMonitor.isCommandK(modifiers: [], characters: "k"))

    // Closed palette: ⌘K must still be intercepted and return .commandK(fieldFocused: false)
    XCTAssertEqual(
      FleetSearchKeyMonitor.key(keyCode: 40, modifiers: [.command], characters: "k", isOpen: false, fieldFocused: false),
      .commandK(fieldFocused: false)
    )
    // Closed palette: navigation keys (arrows, Return, Escape) must pass through (nil)
    XCTAssertNil(FleetSearchKeyMonitor.key(keyCode: 125, modifiers: [], characters: nil, isOpen: false))
    XCTAssertNil(FleetSearchKeyMonitor.key(keyCode: 126, modifiers: [], characters: nil, isOpen: false))
    XCTAssertNil(FleetSearchKeyMonitor.key(keyCode: 36, modifiers: [], characters: "\r", isOpen: false))
    XCTAssertNil(FleetSearchKeyMonitor.key(keyCode: 53, modifiers: [], characters: nil, isOpen: false))

    // Open palette: ⌘K toggles close when focused, or refocuses when unfocused
    XCTAssertEqual(
      FleetSearchKeyMonitor.key(keyCode: 40, modifiers: [.command], characters: "k", isOpen: true, fieldFocused: true),
      .commandK(fieldFocused: true)
    )
    XCTAssertEqual(
      FleetSearchKeyMonitor.key(keyCode: 40, modifiers: [.command], characters: "k", isOpen: true, fieldFocused: false),
      .commandK(fieldFocused: false)
    )

    // End-to-end with FleetSearchPaletteModel
    let model = FleetSearchPaletteModel(searcher: { _ in .hits([], partial: false) }, debounceNanoseconds: 0)
    XCTAssertFalse(model.isOpen)
    let openKey = FleetSearchKeyMonitor.key(keyCode: 40, modifiers: [.command], characters: "k", isOpen: model.isOpen, fieldFocused: false)
    XCTAssertEqual(openKey, .commandK(fieldFocused: false))
    XCTAssertEqual(model.handle(openKey!), .open)
    XCTAssertTrue(model.isOpen)

    let closeKey = FleetSearchKeyMonitor.key(keyCode: 40, modifiers: [.command], characters: "k", isOpen: model.isOpen, fieldFocused: true)
    XCTAssertEqual(closeKey, .commandK(fieldFocused: true))
    XCTAssertEqual(model.handle(closeKey!), .close)
    XCTAssertFalse(model.isOpen)
  }

  // MARK: - 3. FleetConsumer.readDetail 45s timeout, auto-retry & error surfacing

  func testReadDetailUses45SecondTimeoutAutoRetriesAndClearsErrors() async {
    var observedTimeouts: [TimeInterval] = []
    var attempt = 0

    let consumer = FleetConsumer(fetchDetail: { request in
      observedTimeouts.append(request.timeoutInterval)
      attempt += 1
      switch attempt {
      case 1, 2:
        throw URLError(.timedOut)
      case 3, 4:
        let body = Data(#"{"error":"Hub proxy timed out fetching remote session."}"#.utf8)
        return (body, HTTPURLResponse(url: request.url!, statusCode: 503, httpVersion: nil, headerFields: nil)!)
      default:
        let body = Data(#"{"thread":{"key":"paseo:srv.a1","title":"iOS Native App","conversation":{"messages":[{"role":"user","text":"Fix Pure OLED"},{"role":"assistant","text":"Done!"}]}}}"#.utf8)
        return (body, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
      }
    })

    // 1. Timeout retries once using 45s timeout, then sets a clear error in detailErrors[key].
    await consumer.loadDetail("paseo:srv.a1")
    XCTAssertEqual(observedTimeouts, [45, 45])
    XCTAssertNotNil(consumer.detailErrors["paseo:srv.a1"])
    XCTAssertTrue(consumer.detailErrors["paseo:srv.a1"]?.localizedCaseInsensitiveContains("timed out") == true)
    XCTAssertNil(consumer.details["paseo:srv.a1"])

    // 2. HTTP 503 retries once, then surfaces the server error message.
    await consumer.retryLoadDetail("paseo:srv.a1")
    XCTAssertEqual(consumer.detailErrors["paseo:srv.a1"], "Hub proxy timed out fetching remote session.")

    // 3. Subsequent successful load populates full conversation and clears detailErrors[key].
    await consumer.retryLoadDetail("paseo:srv.a1")
    XCTAssertNil(consumer.detailErrors["paseo:srv.a1"])
    XCTAssertEqual(consumer.details["paseo:srv.a1"]?.conversation?.messages.count, 2)
    XCTAssertFalse(consumer.detailLoading.contains("paseo:srv.a1"))
  }
}
