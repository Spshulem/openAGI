import CoreGraphics
import Foundation
import ImageIO
import XCTest
@testable import OpenAGI

final class MacMemoryAndCaptureTests: XCTestCase {
  func testSaveThumbnailScalesDownToJPEGOnBackgroundQueue() throws {
    let width = 1600
    let height = 900
    let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!
    guard let ctx = CGContext(
      data: nil,
      width: width,
      height: height,
      bitsPerComponent: 8,
      bytesPerRow: 0,
      space: colorSpace,
      bitmapInfo: CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
    ) else {
      XCTFail("Failed to allocate test CGContext")
      return
    }
    ctx.setFillColor(red: 0.15, green: 0.45, blue: 0.85, alpha: 1.0)
    ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
    guard let sourceImage = ctx.makeImage() else {
      XCTFail("Failed to create test CGImage")
      return
    }

    let tmpURL = FileManager.default.temporaryDirectory
      .appendingPathComponent("openagi-thumb-\(UUID().uuidString).jpg")
    defer { try? FileManager.default.removeItem(at: tmpURL) }

    let exp = expectation(description: "background JPEG thumbnail written")
    var wrote = false
    DispatchQueue.global(qos: .background).async {
      wrote = ScreenCapturer.saveThumbnail(
        cgImage: sourceImage,
        to: tmpURL.path,
        maxWidth: 640,
        quality: 0.5
      )
      exp.fulfill()
    }
    wait(for: [exp], timeout: 5.0)

    XCTAssertTrue(wrote, "Expected CoreGraphics/ImageIO saveThumbnail to succeed off main thread")
    guard let src = CGImageSourceCreateWithURL(tmpURL as CFURL, nil),
          let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any],
          let outWidth = props[kCGImagePropertyPixelWidth] as? Int,
          let outHeight = props[kCGImagePropertyPixelHeight] as? Int else {
      XCTFail("Expected readable JPEG image metadata at \(tmpURL.path)")
      return
    }
    XCTAssertEqual(outWidth, 640)
    XCTAssertEqual(outHeight, 360)
  }

  func testFrontmostWindowTitleReturnsNilForZeroPidOffMainThread() async {
    let title = await Task.detached(priority: .utility) {
      ScreenCapturer.frontmostWindowTitle(for: 0)
    }.value
    XCTAssertNil(title)
  }

  @MainActor
  func testDerivedCacheKeepsSingleReferenceInstanceAcrossUpdates() {
    let cache = SupervisorWorkspaceDerivedCache()
    let id = ObjectIdentifier(cache)
    var publishedCount = 0
    let cancellable = cache.objectWillChange.sink {
      publishedCount += 1
    }
    defer { cancellable.cancel() }

    cache.pulseKey = "1:2:3"
    cache.pendingApprovalCodes = ["101"]
    cache.fleetWatchesKey = "2:0:0"
    cache.projectsSummaryKey = "3:0:0"

    XCTAssertEqual(ObjectIdentifier(cache), id)
    XCTAssertEqual(cache.pendingApprovalCodes, ["101"])
    XCTAssertEqual(publishedCount, 0, "Derived cache updates must not trigger redundant objectWillChange emissions")
  }

  func testCappedCaptureDimensionsPreservesAspectRatioAndLeavesSmallerDisplaysAlone() {
    let wide = ScreenCapturer.cappedCaptureDimensions(width: 5120, height: 2880)
    XCTAssertEqual(wide.width, 1920)
    XCTAssertEqual(wide.height, 1080)

    let small = ScreenCapturer.cappedCaptureDimensions(width: 1280, height: 720)
    XCTAssertEqual(small.width, 1280)
    XCTAssertEqual(small.height, 720)

    let portrait = ScreenCapturer.cappedCaptureDimensions(width: 2160, height: 3840)
    XCTAssertEqual(portrait.width, 1080)
    XCTAssertEqual(portrait.height, 1920)
  }

  func testShouldSkipIdleCaptureLatchesOnceAndResetsOnActivity() {
    let active = ScreenCapturer.shouldSkipIdleCapture(idleSeconds: 5, alreadyCapturedWhileIdle: false)
    XCTAssertFalse(active.skip)
    XCTAssertFalse(active.nextCapturedWhileIdle)

    let firstIdle = ScreenCapturer.shouldSkipIdleCapture(idleSeconds: 60, alreadyCapturedWhileIdle: active.nextCapturedWhileIdle)
    XCTAssertFalse(firstIdle.skip)
    XCTAssertTrue(firstIdle.nextCapturedWhileIdle)

    let secondIdle = ScreenCapturer.shouldSkipIdleCapture(idleSeconds: 180, alreadyCapturedWhileIdle: firstIdle.nextCapturedWhileIdle)
    XCTAssertTrue(secondIdle.skip)
    XCTAssertTrue(secondIdle.nextCapturedWhileIdle)

    let resumed = ScreenCapturer.shouldSkipIdleCapture(idleSeconds: 2, alreadyCapturedWhileIdle: secondIdle.nextCapturedWhileIdle)
    XCTAssertFalse(resumed.skip)
    XCTAssertFalse(resumed.nextCapturedWhileIdle)
  }
}
