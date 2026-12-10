import Foundation
import UIKit
import XCTest
@testable import OpenAGI

final class ThemeSchemaTests: XCTestCase {
    private var suiteName: String!
    private var defaults: UserDefaults!

    override func setUp() {
        super.setUp()
        suiteName = "sh.openagi.tests.theme.\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
    }

    override func tearDown() {
        defaults.removePersistentDomain(forName: suiteName)
        defaults = nil
        suiteName = nil
        super.tearDown()
    }

    func testDefaultsToPureOLEDAndEmerald() {
        XCTAssertEqual(Theme.defaultSurfaceSchema, .pureOLED)
        XCTAssertEqual(Theme.defaultAccentPalette, .emerald)
        XCTAssertEqual(Theme.currentSurfaceSchema(in: defaults), .pureOLED)
        XCTAssertEqual(Theme.currentAccentPalette(in: defaults), .emerald)
    }

    func testPureOLEDFocusTokenValues() {
        let oled = ThemeSurfaceSchema.pureOLED
        XCTAssertEqual(oled.canvasDarkHex, 0x000000)
        XCTAssertEqual(oled.sidebarDarkHex, 0x000000)
        XCTAssertEqual(oled.surfaceDarkHex, 0x080809)
        XCTAssertEqual(oled.surfaceFillDarkHex, 0x101012)
        XCTAssertEqual(oled.surfaceActiveDarkHex, 0x161619)
        XCTAssertEqual(oled.edgeDarkWhiteAlpha, 0.06, accuracy: 0.0001)

        XCTAssertEqual(ThemeAccentPalette.emerald.darkHex, 0x3ECF8E)
        XCTAssertEqual(ThemeAccentPalette.monochrome.darkHex, 0xEDEDEF)
        XCTAssertEqual(ThemeAccentPalette.violet.darkHex, 0x8B7CF6)
        XCTAssertEqual(ThemeAccentPalette.ice.darkHex, 0x60A5FA)
        XCTAssertEqual(ThemeAccentPalette.amber.darkHex, 0xF59E0B)

        XCTAssertEqual(Theme.hairlineWidth, 0.5, accuracy: 0.0001)
        XCTAssertEqual(Theme.sidebarRowGap, 4, accuracy: 0.0001)
        XCTAssertEqual(Theme.iconSize, 13.5, accuracy: 0.0001)
    }

    func testSurfaceSchemaPersistenceAndFallback() {
        for schema in ThemeSurfaceSchema.allCases {
            Theme.setSurfaceSchema(schema, in: defaults)
            XCTAssertEqual(defaults.string(forKey: Theme.surfaceSchemaKey), schema.rawValue)
            XCTAssertEqual(Theme.currentSurfaceSchema(in: defaults), schema)
        }

        defaults.set("unknown_schema", forKey: Theme.surfaceSchemaKey)
        XCTAssertEqual(Theme.currentSurfaceSchema(in: defaults), .pureOLED)
    }

    func testAccentPalettePersistenceAndFallback() {
        for palette in ThemeAccentPalette.allCases {
            Theme.setAccentPalette(palette, in: defaults)
            XCTAssertEqual(defaults.string(forKey: Theme.accentPaletteKey), palette.rawValue)
            XCTAssertEqual(Theme.currentAccentPalette(in: defaults), palette)
        }

        defaults.set("unknown_accent", forKey: Theme.accentPaletteKey)
        XCTAssertEqual(Theme.currentAccentPalette(in: defaults), .emerald)
    }

    func testResetSchemasRestoresPureOLEDAndEmerald() {
        Theme.setSurfaceSchema(.midnight, in: defaults)
        Theme.setAccentPalette(.violet, in: defaults)
        XCTAssertEqual(Theme.currentSurfaceSchema(in: defaults), .midnight)
        XCTAssertEqual(Theme.currentAccentPalette(in: defaults), .violet)

        Theme.resetSchemas(in: defaults)
        XCTAssertEqual(Theme.currentSurfaceSchema(in: defaults), .pureOLED)
        XCTAssertEqual(Theme.currentAccentPalette(in: defaults), .emerald)
    }

    func testAllExpectedSchemasAndPalettesExist() {
        XCTAssertEqual(ThemeSurfaceSchema.allCases, [.pureOLED, .pureWhite, .obsidian, .graphite, .midnight])
        XCTAssertEqual(ThemeAccentPalette.allCases, [.emerald, .monochrome, .violet, .ice, .amber])
        XCTAssertTrue(ThemeSurfaceSchema.pureWhite.isLightSurface)
        XCTAssertFalse(ThemeSurfaceSchema.pureOLED.isLightSurface)
        XCTAssertEqual(ThemeSurfaceSchema.pureWhite.canvasDarkHex, 0xFFFFFF)
        XCTAssertEqual(ThemeSurfaceSchema.pureWhite.sidebarDarkHex, 0xFAFAFB)
    }

    func testLiveDarkThemeColorsFollowStoredStandardDefaults() {
        let prevSurface = UserDefaults.standard.string(forKey: Theme.surfaceSchemaKey)
        let prevAccent = UserDefaults.standard.string(forKey: Theme.accentPaletteKey)
        defer {
            if let prevSurface {
                UserDefaults.standard.set(prevSurface, forKey: Theme.surfaceSchemaKey)
            } else {
                UserDefaults.standard.removeObject(forKey: Theme.surfaceSchemaKey)
            }
            if let prevAccent {
                UserDefaults.standard.set(prevAccent, forKey: Theme.accentPaletteKey)
            } else {
                UserDefaults.standard.removeObject(forKey: Theme.accentPaletteKey)
            }
        }

        let darkTraits = UITraitCollection(userInterfaceStyle: .dark)

        Theme.resetSchemas()
        let pureBlackCanvas = UIColor(Theme.canvas).resolvedColor(with: darkTraits)
        var r: CGFloat = -1, g: CGFloat = -1, b: CGFloat = -1, a: CGFloat = -1
        pureBlackCanvas.getRed(&r, green: &g, blue: &b, alpha: &a)
        XCTAssertEqual(r, 0, accuracy: 0.005)
        XCTAssertEqual(g, 0, accuracy: 0.005)
        XCTAssertEqual(b, 0, accuracy: 0.005)

        Theme.surfaceSchema = .midnight
        let midnightCanvas = UIColor(Theme.canvas).resolvedColor(with: darkTraits)
        midnightCanvas.getRed(&r, green: &g, blue: &b, alpha: &a)
        XCTAssertEqual(r, CGFloat(0x07) / 255, accuracy: 0.01)
        XCTAssertEqual(g, CGFloat(0x0A) / 255, accuracy: 0.01)
        XCTAssertEqual(b, CGFloat(0x12) / 255, accuracy: 0.01)

        Theme.accentPalette = .violet
        let violetAccent = UIColor(Theme.live).resolvedColor(with: darkTraits)
        violetAccent.getRed(&r, green: &g, blue: &b, alpha: &a)
        XCTAssertEqual(r, CGFloat(0x8B) / 255, accuracy: 0.01)
        XCTAssertEqual(g, CGFloat(0x7C) / 255, accuracy: 0.01)
        XCTAssertEqual(b, CGFloat(0xF6) / 255, accuracy: 0.01)
    }

    func testInlineTranscriptRetryBannerTriggersOnlyForFallbackFailure() {
        // Loading failed while only 1-word fallback summary ("Image") exists -> show inline retry strip.
        XCTAssertTrue(
            FleetConversationView.shouldShowInlineTranscriptRetry(
                loadError: "Timed out",
                isLoading: false,
                hasFullTranscript: false,
                hasRenderableContent: true
            )
        )
        // Still loading -> do not show failure strip yet.
        XCTAssertFalse(
            FleetConversationView.shouldShowInlineTranscriptRetry(
                loadError: "Timed out",
                isLoading: true,
                hasFullTranscript: false,
                hasRenderableContent: true
            )
        )
        // Full transcript loaded -> do not show fallback retry strip.
        XCTAssertFalse(
            FleetConversationView.shouldShowInlineTranscriptRetry(
                loadError: "Timed out",
                isLoading: false,
                hasFullTranscript: true,
                hasRenderableContent: true
            )
        )
        // No renderable content -> full error view handles it instead of inline strip.
        XCTAssertFalse(
            FleetConversationView.shouldShowInlineTranscriptRetry(
                loadError: "Timed out",
                isLoading: false,
                hasFullTranscript: false,
                hasRenderableContent: false
            )
        )
        // No error -> no strip.
        XCTAssertFalse(
            FleetConversationView.shouldShowInlineTranscriptRetry(
                loadError: nil,
                isLoading: false,
                hasFullTranscript: false,
                hasRenderableContent: true
            )
        )
    }
}
