import XCTest
@testable import SupervisorChannelsKit

final class NeedsYouDistinctSectionsTests: XCTestCase {
    func testADecisionSaysEachThingOnce() {
        let sections: [SupervisorNeedsYouDigest.Section] = [
            .init(kind: .goal, text: "Ship the redesigned checkout.", ordinal: 0),
            .init(kind: .state, text: "PR #412 is green.", ordinal: 1),
            .init(kind: .blocker, text: "Merge PR #412 and deploy?", ordinal: 2),      // the headline again
            .init(kind: .decision, text: "ship the  redesigned checkout", ordinal: 3), // the goal again
            .init(kind: .recommendation, text: "Merge and hold the deploy.", ordinal: 4),
            .init(kind: .evidence, text: "   ", ordinal: 5)
        ]
        let kept = SupervisorNeedsYouDigest.distinct(sections, headline: "Merge PR #412 and deploy?")
        XCTAssertEqual(kept.map(\.kind), [.goal, .state, .recommendation])
        XCTAssertEqual(SupervisorNeedsYouDigest.distinct(sections, headline: nil).count, 4, "without a headline only the repeat goes")
    }
}
