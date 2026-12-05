import Foundation
import SupervisorChannelsKit
import XCTest
@testable import OpenAGI

final class CodingWorkspaceDecodingTests: XCTestCase {
    func testDecodesCodingSearchAndEventsEnvelopes() throws {
        let eventsJSON = """
        {
          "chatId": "chat_019ad500-1111-7000-8000-000000000001",
          "hasMore": true,
          "events": [
            {
              "eventId": "evt_1",
              "chatId": "chat_019ad500-1111-7000-8000-000000000001",
              "seq": 1,
              "type": "message",
              "role": "user",
              "text": "Audit webhook retries",
              "executedBy": "linked:paseo:claude",
              "ts": "2026-12-01T00:00:00Z"
            }
          ]
        }
        """
        let decoded = try JSONDecoder().decode(CodingEventsResponse.self, from: Data(eventsJSON.utf8))
        XCTAssertTrue(decoded.hasMore)
        XCTAssertEqual(decoded.events.count, 1)
        XCTAssertEqual(decoded.events[0].executedBy, "linked:paseo:claude")
    }
}
