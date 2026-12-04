import XCTest
@testable import OpenAGI

// The compact chat: tool use said in one quiet row, tables that fit the
// screen, type sized from the chat size. Synthetic data only.
final class ChatToolsTests: XCTestCase {
    private func steps(_ names: [String], ok: Bool? = true) -> [ChatToolStep] {
        names.map { ChatToolStep(name: $0, ok: ok) }
    }

    func testToolNamesReadAsPlainWords() {
        XCTAssertEqual(ChatToolSummary.displayName("fleet_status"), "fleet status")
        XCTAssertEqual(ChatToolSummary.displayName("mcp__github__search_issues"), "search issues")
        XCTAssertEqual(ChatToolSummary.displayName("web-search"), "web search")
    }

    func testTheRowSaysWhatWasUsedInAFewWords() {
        XCTAssertNil(ChatToolSummary.label([]))
        XCTAssertEqual(ChatToolSummary.label(steps(["fleet_status"])), "Used fleet status")
        XCTAssertEqual(ChatToolSummary.label(steps(["fleet_status", "web_search", "web_search"])), "Used fleet status and web search (2)")
        XCTAssertEqual(ChatToolSummary.label(steps(["a_tool", "b_tool", "c_tool"])), "Used a tool, b tool and c tool")
        XCTAssertEqual(ChatToolSummary.label(steps(["a", "b", "c", "d", "e"])), "Used a, b and 3 more")
        let mixed = [ChatToolStep(name: "fleet_status", ok: true), ChatToolStep(name: "web_search", ok: false)]
        XCTAssertEqual(ChatToolSummary.label(mixed), "Used fleet status and web search · 1 didn't work")
    }

    func testWhileStreamingTheStepRunningNowIsTheWorkingLines() {
        var reply = ChatMessage(role: .assistant, text: "", isStreaming: true)
        reply.tools = steps(["fleet_status", "web_search"], ok: nil)
        reply.activity = "Using web search"
        XCTAssertEqual(ChatToolSummary.finishedSteps(reply).map(\.name), ["fleet_status"])
        reply.activity = "Thinking"   // back to the model: every tool so far is done
        XCTAssertEqual(ChatToolSummary.finishedSteps(reply).map(\.name), ["fleet_status", "web_search"])
        reply.isStreaming = false
        XCTAssertEqual(ChatToolSummary.finishedSteps(reply).count, 2)
    }

    func testTableCellsShareTheScreenWithinReadableBounds() {
        // Three columns on a 390pt phone: each may grow to about a third.
        XCTAssertEqual(MarkdownTableLayout.cellMaxWidth(available: 362, columns: 3), 120, accuracy: 0.5)
        // Two columns on a wide screen: capped, long text wraps.
        XCTAssertEqual(MarkdownTableLayout.cellMaxWidth(available: 1000, columns: 2), 300)
        // Eight columns on a phone: never unreadably narrow; the table scrolls.
        XCTAssertEqual(MarkdownTableLayout.cellMaxWidth(available: 362, columns: 8), 90)
        XCTAssertEqual(MarkdownTableLayout.cellMaxWidth(available: 0, columns: 3), 300, "before the width is known")
    }

    func testHeadingsAndTablesScaleFromTheChatSize() {
        XCTAssertEqual(MarkdownMetrics.headingSize(level: 1, body: 15), 19)
        XCTAssertEqual(MarkdownMetrics.headingSize(level: 2, body: 15), 17)
        XCTAssertEqual(MarkdownMetrics.headingSize(level: 4, body: 15), 15)
        XCTAssertEqual(MarkdownMetrics.tableSize(15), 14)
        XCTAssertEqual(MarkdownMetrics.lineSpacing(15), 3)
    }

    func testToolsSurviveARelaunchAndComeFromHistory() throws {
        var reply = ChatMessage(role: .assistant, text: "All green.")
        reply.tools = [ChatToolStep(name: "fleet_status", ok: true), ChatToolStep(name: "web_search", ok: nil)]
        XCTAssertEqual(ChatHistoryCodec.message(ChatHistoryCodec.saved(reply)).tools, reply.tools)
        XCTAssertNil(ChatHistoryCodec.saved(ChatMessage(role: .assistant, text: "No tools.")).tools, "older cache shape kept")

        let json = #"{"id":"m2","role":"assistant","text":"All green.","at":"2026-12-04T10:00:00Z","tools":[{"name":"fleet_status","ok":true},{"name":"web_search","ok":false}]}"#
        let stored = try ProtocolDecoder.json.decode(ConversationMessage.self, from: Data(json.utf8))
        let merged = ChatHistoryMerge.merge(local: [], server: [stored])
        XCTAssertEqual(merged.first?.tools, [ChatToolStep(name: "fleet_status", ok: true), ChatToolStep(name: "web_search", ok: false)])
    }
}
