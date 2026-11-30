import XCTest

// Throwaway: fails on its first run and passes on the retry.
final class RetrySmokeTests: XCTestCase {
    func testFailsOnceThenPasses() throws {
        let marker = FileManager.default.temporaryDirectory.appendingPathComponent("openagi-retry-smoke-marker")
        if FileManager.default.fileExists(atPath: marker.path) { return }
        try Data("1".utf8).write(to: marker)
        XCTFail("deliberate first-run failure")
    }

    func testAlwaysPasses() {
        XCTAssertTrue(true)
    }

    func testAlwaysFails() {
        XCTFail("deliberate hard failure")
    }
}
