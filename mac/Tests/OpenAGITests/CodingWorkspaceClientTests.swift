import Foundation
import SupervisorChannelsKit
import XCTest
@testable import OpenAGI

private final class CodingMockURLProtocol: URLProtocol {
  static var handler: ((URLRequest) throws -> (HTTPURLResponse, Data))?

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

  override func startLoading() {
    guard let handler = Self.handler else {
      client?.urlProtocol(self, didFailWithError: URLError(.badURL))
      return
    }
    do {
      let (resp, data) = try handler(request)
      client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
      client?.urlProtocol(self, didLoad: data)
      client?.urlProtocolDidFinishLoading(self)
    } catch {
      client?.urlProtocol(self, didFailWithError: error)
    }
  }

  override func stopLoading() {}
}

@MainActor
final class CodingWorkspaceClientTests: XCTestCase {
  func testRefreshAndSearchDecodeCanonicalCodingAPI() async throws {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [CodingMockURLProtocol.self]
    let session = URLSession(configuration: config)

    var capturedSearchQuery: String?
    CodingMockURLProtocol.handler = { req in
      let url = req.url!
      let status = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
      if url.path == "/coding/api/projects" {
        let body = #"{"projects":[{"projectId":"prj_1","slug":"demo","name":"Demo","stats":{"total":1,"active":1,"archived":0,"waiting":0}}]}"#
        return (status, Data(body.utf8))
      }
      if url.path == "/coding/api/chats" {
        let body = #"{"chats":[{"chatId":"chat_019ad500-1111-7000-8000-000000000001","projectId":"prj_1","hostNodeId":"local","title":"Fix tests","executionState":"verified_resumable","provider":"codex","status":"idle","eventCount":2,"lastSeq":2,"lastMessagePreview":"Tests pass"}]}"#
        return (status, Data(body.utf8))
      }
      if url.path == "/coding/api/search" {
        capturedSearchQuery = url.query
        let body = #"{"query":"C++","hits":[{"eventId":"evt_1","chatId":"chat_019ad500-1111-7000-8000-000000000001","projectId":"prj_1","hostNodeId":"local","sourceKind":"codex","archived":false,"role":"assistant","snippet":"C++ tests pass"}]}"#
        return (status, Data(body.utf8))
      }
      return (status, Data("{}".utf8))
    }

    let client = CodingWorkspaceClient(testSession: session, baseURL: URL(string: "http://127.0.0.1:43210")!, token: "test-tok")
    await client.refresh(includeArchived: true)
    XCTAssertEqual(client.projects.count, 1)
    XCTAssertEqual(client.chats.count, 1)
    XCTAssertEqual(client.chats[0].executionState, .verifiedResumable)

    await client.search(query: "C++")
    XCTAssertEqual(client.searchHits.count, 1)
    XCTAssertEqual(client.searchHits[0].chatId, "chat_019ad500-1111-7000-8000-000000000001")
    XCTAssertTrue(capturedSearchQuery?.contains("query=C%2B%2B") == true, "literal + must be percent-encoded as %2B")
  }
}
