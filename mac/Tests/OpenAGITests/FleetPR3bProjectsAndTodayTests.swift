import XCTest
@testable import OpenAGI

final class FleetPR3bProjectsAndTodayTests: XCTestCase {
  func testTaskTriageSplitSeparatesToDecideFromErrandsAndExcludesAgentQueue() {
    let tasks = [
      MacTaskItem(id: "t1", queue: "user", title: "Decide whether to answer marketer", status: "pending", triageCategory: "today_decide", triageReason: "Undated decision"),
      MacTaskItem(id: "t2", queue: "user", title: "Pick up groceries", status: "pending", triageCategory: "today_errand", triageReason: "Personal task"),
      MacTaskItem(id: "t3", queue: "user", title: "Old completed", status: "completed", triageCategory: "today_decide"),
      MacTaskItem(id: "t4", queue: "agent", title: "Agent background job", status: "pending", triageCategory: "today_decide")
    ]
    XCTAssertEqual(MacTaskTriageSplit.toDecideTasks(from: tasks).map(\.id), ["t1"])
    XCTAssertEqual(MacTaskTriageSplit.errandTasks(from: tasks).map(\.id), ["t2"])
  }

  func testPrimaryAndSystemDestinationsMatchFourTabModel() {
    XCTAssertEqual(MacTaskTriageSplit.primaryDestinationIDs, ["nav:needsYou", "nav:projects", "nav:general", "nav:tasks"])
    XCTAssertEqual(MacTaskTriageSplit.systemDestinationIDs, ["nav:schedules", "nav:hosts", "nav:activity"])
  }

  func testFleetConversationMessageDecodesOptionalSeq() throws {
    let modern = #"{"id":"seq:9","seq":9,"role":"assistant","text":"Hello"}"#
    let decoded = try JSONDecoder().decode(FleetConversationMessage.self, from: Data(modern.utf8))
    XCTAssertEqual(decoded.seq, 9)

    let legacy = #"{"id":"m1","role":"user","text":"Hi"}"#
    let legacyDecoded = try JSONDecoder().decode(FleetConversationMessage.self, from: Data(legacy.utf8))
    XCTAssertNil(legacyDecoded.seq)
  }

  func testMacTaskItemDecodesWithAndWithoutTriageFields() throws {
    let legacy = #"{"id":"t_old","queue":"user","title":"Legacy task","status":"pending"}"#
    let decodedLegacy = try JSONDecoder().decode(MacTaskItem.self, from: Data(legacy.utf8))
    XCTAssertNil(decodedLegacy.triageCategory)
    XCTAssertNil(decodedLegacy.triageReason)

    let modern = #"{"id":"t_new","queue":"user","title":"New task","status":"pending","triageCategory":"today_decide","triageReason":"Undated"}"#
    let decodedModern = try JSONDecoder().decode(MacTaskItem.self, from: Data(modern.utf8))
    XCTAssertEqual(decodedModern.triageCategory, "today_decide")
    XCTAssertEqual(decodedModern.triageReason, "Undated")
  }
}
