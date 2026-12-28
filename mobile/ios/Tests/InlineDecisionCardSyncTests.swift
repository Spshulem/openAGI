import XCTest
@testable import OpenAGI

final class InlineDecisionCardSyncTests: XCTestCase {
    @MainActor
    private func makeModel() -> AppModel {
        let dir = FileManager.default.temporaryDirectory.appending(path: "sync-test-\(UUID().uuidString)")
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let creds = Credentials(server: URL(string: "https://hub.example.com")!, nodeID: "ios-test", token: "tok")
        return AppModel(
            credentials: creds,
            store: SnapshotStore(directory: dir),
            queue: OutboundQueue(directory: dir),
            chatDirectory: dir
        )
    }

    @MainActor
    func testTombstonedAndHandledCardsResolveImmediately() {
        let model = makeModel()
        model.latestFleetState = FleetState(
            questions: [
                FleetQuestion(id: "fq_open", title: "Open", needsYou: true),
                FleetQuestion(id: "fq_closed", title: "Closed", needsYou: false)
            ],
            cards: [
                SupervisorCard(id: "ac-open", headline: "Still open", threadKey: "paseo:srv.open"),
                SupervisorCard(id: "other-card", headline: "Thread open", threadKey: "paseo:srv.shared")
            ]
        )

        let openQ = DecisionCardItem(id: "q-1", title: "Open", kind: "choice", questionId: "fq_open")
        let closedQ = DecisionCardItem(id: "q-2", title: "Closed", kind: "choice", questionId: "fq_closed")
        let goneQ = DecisionCardItem(id: "q-3", title: "Gone", kind: "choice", questionId: "fq_gone")
        let goneSyn = DecisionCardItem(id: "syn-12930", title: "Gone", kind: "choice", targetThreadKey: "paseo:srv.12930")
        let openAc = DecisionCardItem(id: "ac-open", title: "Open AC", kind: "choice")
        let openThread = DecisionCardItem(id: "syn-shared", title: "Shared", kind: "choice", targetThreadKey: "paseo:srv.shared")

        XCTAssertNil(model.liveResolvedStatus(for: openQ))
        XCTAssertEqual(model.liveResolvedStatus(for: closedQ), "closed")
        XCTAssertEqual(model.liveResolvedStatus(for: goneQ), "closed")
        XCTAssertEqual(model.liveResolvedStatus(for: goneSyn), "closed")
        XCTAssertNil(model.liveResolvedStatus(for: openAc))
        XCTAssertNil(model.liveResolvedStatus(for: openThread))

        model.markCardActedOptimistically(cardID: "ac-open", questionID: "fq_open")
        XCTAssertEqual(model.liveResolvedStatus(for: openQ), "answered")
        XCTAssertEqual(model.liveResolvedStatus(for: openAc), "answered")
    }
}
