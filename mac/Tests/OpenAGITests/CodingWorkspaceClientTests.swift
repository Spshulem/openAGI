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

  func testSendReplyPostsToCodingReplyRouteAndReloadsEvents() async throws {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [CodingMockURLProtocol.self]
    let session = URLSession(configuration: config)

    var postedMethod: String?
    var postedPath: String?
    var reloadedEvents = false
    CodingMockURLProtocol.handler = { req in
      let url = req.url!
      if url.path == "/coding/api/chats/chat_1/reply" {
        postedMethod = req.httpMethod
        postedPath = url.path
        let status = HTTPURLResponse(url: url, statusCode: 202, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
        let body = #"{"receipt":{"requestId":"req_1","chatId":"chat_1","text":"Ship it","senderDevice":"mac","status":"queued","revision":1},"deduped":false}"#
        return (status, Data(body.utf8))
      }
      if url.path == "/coding/api/chats/chat_1/events" {
        reloadedEvents = true
        let status = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
        let body = #"{"chatId":"chat_1","hasMore":false,"events":[{"eventId":"evt_2","chatId":"chat_1","seq":2,"type":"message","role":"user","text":"Ship it"}]}"#
        return (status, Data(body.utf8))
      }
      let status = HTTPURLResponse(url: url, statusCode: 409, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
      return (status, Data(#"{"error":"history_only","message":"Chat is history-only"}"#.utf8))
    }

    let client = CodingWorkspaceClient(testSession: session, baseURL: URL(string: "http://127.0.0.1:43210")!, token: "test-tok")
    let res = await client.sendReply(chatId: "chat_1", text: "Ship it", requestId: "req_1")
    XCTAssertTrue(res.ok)
    XCTAssertEqual(res.message, "Queued for coding session.")
    XCTAssertEqual(postedMethod, "POST")
    XCTAssertEqual(postedPath, "/coding/api/chats/chat_1/reply")
    XCTAssertTrue(reloadedEvents)
    XCTAssertEqual(client.eventsByChat["chat_1"]?.count, 1)

    let rejected = await client.sendReply(chatId: "chat_history", text: "Ping")
    XCTAssertFalse(rejected.ok)
    XCTAssertTrue(rejected.message.contains("409"))
  }
}
