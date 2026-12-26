import Foundation
import XCTest
@testable import SupervisorChannelsKit

final class CachedISO8601ParserTests: XCTestCase {
    func testMatchesFoundationAcrossFormats() {
        let frac = ISO8601DateFormatter()
        frac.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let plain = ISO8601DateFormatter()
        plain.formatOptions = [.withInternetDateTime]

        let samples = [
            "2026-12-25T22:15:36Z",
            "2026-12-25T22:15:36.5Z",
            "2026-12-25T22:15:36.123Z",
            "2026-12-25T22:15:36.123456Z",
            "2026-12-25T22:15:36.123456789Z",
            "2026-12-25T15:15:36-07:00",
            "2026-12-25T15:15:36.450+05:30",
            "2024-02-29T00:00:00Z",
            "2000-02-29T23:59:59Z",
            "1970-01-01T00:00:00Z",
            "1969-12-31T23:59:59Z",
            "2026-07-04T12:34:56+0000",
            "2026-07-04T12:34:56-04"
        ]

        for s in samples {
            let expected = frac.date(from: s) ?? plain.date(from: s)
            let actual = CachedISO8601Parser.parse(s)
            XCTAssertNotNil(expected, "Foundation failed on \(s)")
            XCTAssertNotNil(actual, "CachedISO8601Parser failed on \(s)")
            if let expected, let actual {
                XCTAssertEqual(actual.timeIntervalSince1970, expected.timeIntervalSince1970, accuracy: 0.0005, "Mismatch for \(s)")
            }
        }
    }

    func testDateOnlyFlag() {
        XCTAssertNil(CachedISO8601Parser.parse("2026-12-25", allowDateOnly: false))
        let parsed = CachedISO8601Parser.parse("2026-12-25", allowDateOnly: true)
        XCTAssertNotNil(parsed)
        let plain = ISO8601DateFormatter()
        XCTAssertEqual(parsed?.timeIntervalSince1970 ?? 0, plain.date(from: "2026-12-25T00:00:00Z")!.timeIntervalSince1970, accuracy: 0.0001)
    }

    func testInvalidStringsReturnNil() {
        for bad in ["", "not-a-date", "2023-02-29T00:00:00Z", "2026-13-01T00:00:00Z", "2026-01-01T25:00:00Z", "2026-01-01T00:00:00"] {
            XCTAssertNil(CachedISO8601Parser.parse(bad), "Expected nil for \(bad)")
        }
    }

    func testFormatRoundTrip() {
        let input = "2026-12-25T22:15:36Z"
        let date = CachedISO8601Parser.parse(input)!
        XCTAssertEqual(CachedISO8601Parser.format(date), input)

        let fracInput = "2026-12-25T22:15:36.456Z"
        let fracDate = CachedISO8601Parser.parse(fracInput)!
        XCTAssertEqual(CachedISO8601Parser.format(fracDate, fractionalSeconds: true), fracInput)
    }
}
